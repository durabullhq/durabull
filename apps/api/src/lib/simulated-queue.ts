/** A BullMQ queue without Redis, for tests that run the alert monitor over simulated hours. */

const MINUTE = 60_000

export type Finish = 'completed' | 'failed'
export interface SimulatedQueueOptions {
  metrics?: boolean
  removeOnComplete?: boolean
  removeOnFail?: boolean
  /** `removeOnFail: { count }`. */
  keepFailed?: number
  maxEvents?: number
}

export class SimulatedQueue {
  waiting = 0
  prioritized = 0
  active = 0
  /** When each delayed job is due. */
  delayed: number[] = []
  paused = false
  limited = false
  kept = { completed: 0, failed: 0 }
  events: Array<{ at: number; event: string }> = []
  metrics = { completed: emptyMetrics(), failed: emptyMetrics() }
  failures: number[] = []
  scans = 0
  readonly keys = {
    events: 'events',
    meta: 'meta',
    limiter: 'limiter',
    failed: 'failed',
    delayed: 'delayed',
  }

  constructor(readonly options: SimulatedQueueOptions = {}) {}

  emit(event: string, at: number) {
    this.events.push({ at, event })
    const max = this.options.maxEvents ?? 10_000
    if (this.events.length > max) this.events.splice(0, this.events.length - max)
  }

  add(count: number, at: number) {
    this.waiting += count
    for (let index = 0; index < count; index += 1) this.emit('waiting', at)
  }

  finish(kind: Finish, at: number, count = 1) {
    for (let index = 0; index < count; index += 1) {
      this.emit('active', at)
      this.emit(kind, at)
      const removed =
        kind === 'completed' ? this.options.removeOnComplete : this.options.removeOnFail
      if (!removed) this.kept[kind] += 1
      if (kind === 'failed' && !removed) {
        this.failures.push(at)
        this.kept.failed = Math.min(this.kept.failed, this.options.keepFailed ?? Infinity)
      }
      if (this.options.metrics) collect(this.metrics[kind], at)
    }
  }

  private keptFailures = () => (this.kept.failed ? this.failures.slice(-this.kept.failed) : [])

  getJobCounts = async () => ({
    failed: this.kept.failed,
    completed: this.kept.completed,
    active: this.active,
    waiting: this.paused ? 0 : this.waiting,
    paused: this.paused ? this.waiting : 0,
    prioritized: this.prioritized,
    delayed: this.delayed.length,
  })

  getMetrics = async (kind: Finish, start: number, end: number) => {
    const { count, prevTS, prevCount, data } = this.metrics[kind]
    return { meta: { count, prevTS, prevCount }, data: data.slice(start, end + 1), count }
  }

  /** The reply of the script in alert-queue-sample.ts, which is tested against a real Redis. */
  client = Promise.resolve({
    defineCommand: () => {},
    zcount: async (key: string, min: string, max: string) => {
      const scores =
        key === 'failed' ? this.keptFailures() : this.delayed.map((due) => due * 0x1000)
      const above = min === '-inf' ? -Infinity : Number(min.slice(1))
      const below = max === '+inf' ? Infinity : Number(max.slice(1))
      return scores.filter((score) => score > above && score < below).length
    },
    zrevrange: async () =>
      this.keptFailures()
        .slice(-1)
        .flatMap((at) => ['job', String(at)]),
    durabullScanQueueEvents: async (...args: Array<string | number>) => {
      this.scans += 1
      const startAt = Number(args[5])
      const countAll = args[8] === '1'
      const until = Number(args[9])
      const now = Number(args[10])
      const slotMs = Number(args[12])
      const ends = args.slice(13).map(Number)
      let early: [number, number, number] = [0, 0, 0]
      const late: [number, number] = [0, 0]
      const held = this.paused || this.limited ? 1 : 0
      if (held && !countAll) return [0, 1, 1, '', 0, 0, 0, [], 0, 0, 0, 0, 0]
      const counts = new Map<number, [number, number]>()
      let newest = 0
      for (const { at, event } of [...this.events].reverse()) {
        if (at < startAt) break
        if (event !== 'completed' && event !== 'failed') continue
        newest ||= at
        if (!countAll) break
        const kind = event === 'failed' ? 0 : 1
        if (at >= until) {
          late[kind] += 1
          continue
        }
        const minute = Math.floor((now - at) / slotMs)
        const entry = counts.get(minute) ?? [0, 0]
        entry[kind] += 1
        while (ends.length > 0 && at <= (ends.at(-1) ?? 0)) early = [ends.pop() ?? 0, 0, 0]
        if (early[0] > 0) early[kind === 0 ? 1 : 2] += 1
        counts.set(minute, entry)
      }
      const head = this.events[0]?.at
      const reaches = head !== undefined && head <= startAt
      return [
        0,
        held,
        1,
        '',
        reaches ? 1 : 0,
        newest,
        reaches ? 0 : (head ?? 0),
        [...counts].flatMap(([minute, [failed, completed]]) => [minute, failed, completed]),
        ...early,
        ...late,
      ]
    },
  })
}

function emptyMetrics() {
  return { count: 0, prevTS: 0, prevCount: 0, data: [] as number[] }
}

/** BullMQ's collectMetrics.lua. */
function collect(meta: ReturnType<typeof emptyMetrics>, at: number) {
  meta.count += 1
  const count = meta.count - 1
  if (!meta.prevTS) {
    meta.prevTS = at
    return
  }
  const points = Math.floor(at / MINUTE) - Math.floor(meta.prevTS / MINUTE)
  if (points <= 0) return
  meta.data.unshift(...Array(points - 1).fill(0), count - meta.prevCount)
  meta.prevCount = count
  meta.prevTS = at
}
