/**
 * Random queues against the evaluator. The jobs are known, so the right answer is too. A rule may be
 * undecided, but what it calls certain must be true, and it must not stay undecided for no reason.
 */
import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import type { AlertRule } from '@durabull/dal'
import { type CursorState, evaluateRule, planHistory } from './alert-evaluator'
import {
  advanceHistory,
  longestPoll,
  MINUTE_MS,
  restoreHistory,
  serializeHistory,
} from './alert-history'
import {
  confirmWithEvents,
  createScanBudget,
  readQueueSnapshot,
  type SampledQueue,
} from './alert-queue-sample'
import { type Finish, SimulatedQueue } from './simulated-queue'

const START = Date.parse('2026-03-02T08:00:00.000Z')
const RUNS = Number(process.env.ALERT_CERTAINTY_RUNS ?? 400)
const FIRST = Number(process.env.ALERT_CERTAINTY_FIRST ?? 1)

function random(seed: number) {
  let state = seed * 2654435761
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (from: number, to: number) => from + Math.floor(next() * (to - from + 1))
  return {
    next,
    int,
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]) => items[int(0, items.length - 1)] as T,
  }
}

interface Job {
  at: number
  kind: Finish
}

const rule = (type: AlertRule['type'], config: Record<string, number>) =>
  ({ id: type, type, config }) as unknown as AlertRule

/** Failed and completed jobs are read one after the other, so each has its own start and end. */
function meets(
  { type, config }: AlertRule,
  jobs: Job[],
  from: Record<Finish, number>,
  to: Record<Finish, number>
): boolean {
  const counted = config as Record<string, number>
  let failed = 0
  let total = 0
  for (const job of jobs) {
    if (job.at <= from[job.kind] || job.at > to[job.kind]) continue
    total += 1
    if (job.kind === 'failed') failed += 1
  }
  if (type === 'queue_stalled') return total === 0
  if (type === 'failure_threshold') return failed >= (counted.count ?? 0)
  return total >= (counted.minSample ?? 0) && failed > (counted.rate ?? 0) * total
}

async function run(seed: number) {
  const { next, int, chance, pick } = random(seed)
  const metrics = chance(0.6)
  const options = {
    metrics,
    removeOnComplete: chance(0.5),
    // Without metrics, failures that are removed at once are invisible, as documented.
    removeOnFail: metrics && chance(0.3),
    ...(chance(0.2) ? { keepFailed: int(1, 30) } : {}),
    maxEvents: chance(0.25) ? int(20, 400) : 100_000,
    ...(chance(0.25) ? { maxDataPoints: pick([1, 3, 5, 15]) } : {}),
  }
  const queue = new SimulatedQueue(options)
  const windowMinutes = pick([1, 2, 5, 5, 10, 15, 30])
  const other = pick([1, 3, 5, 15])
  const base = pick([0.05, 0.5, 2, 8])
  const share = pick([0, 0.1, 0.2, 0.5])
  const rules = [
    rule('failure_rate', {
      rate: pick([0.1, 0.2, 0.5]),
      windowMinutes,
      minSample: pick([1, 5, 20, 40]),
    }),
    rule('failure_threshold', { count: int(1, 30), windowMinutes: other }),
    rule('queue_stalled', { stalledMinutes: pick([1, 3, 10]) }),
  ].filter((_, index) => index === seed % 3 || chance(0.5))
  const plan = planHistory(rules)

  // Jobs, with quiet stretches and bursts, from before anybody watched.
  const before = int(0, 40)
  const minutes = before + windowMinutes + int(5, 30)
  const jobs: Job[] = []
  let factor = 1
  for (let minute = 0; minute < minutes; minute += 1) {
    if (chance(0.15)) factor = pick([0, 0, 1, 1, 4])
    const add = (count: number, failing: number, from: number, length: number) => {
      for (let index = 0; index < count; index += 1) {
        const at = Math.floor(START + minute * MINUTE_MS + from + next() * length)
        jobs.push({ at, kind: chance(failing) ? 'failed' : 'completed' })
      }
    }
    add(Math.floor(base * factor + next()), share, 0, MINUTE_MS)
    if (chance(0.12)) add(int(1, 40), pick([0, 0.5, 1]), int(0, 59_000), pick([1, 100, 900]))
  }
  jobs.sort((a, b) => a.at - b.at)
  let finished = 0
  let now = START
  const pass = (ms: number) => {
    now += Math.round(ms)
    setSystemTime(now)
    for (let job = jobs[finished]; job && job.at <= now; job = jobs[finished]) {
      queue.finish(job.kind, job.at)
      finished += 1
    }
  }
  queue.waiting = 5
  queue.emit('waiting', START - 100 * MINUTE_MS)

  // Reading takes time, in which jobs finish.
  const lag = pick([1, 50, 900])
  const client = await queue.client
  const slow = {
    keys: queue.keys,
    getMetrics: queue.getMetrics,
    getJobCounts: async () => {
      pass(next() * lag)
      return queue.getJobCounts()
    },
    client: Promise.resolve({
      ...client,
      time: async () => {
        pass(next() * lag)
        return client.time()
      },
      zcount: async (key: string, min: string, max: string) => {
        if (key === 'failed') pass(next() * lag)
        return client.zcount(key, min, max)
      },
      durabullScanQueueEvents: async (...args: Array<string | number>) => {
        pass(next() * lag)
        return client.durabullScanQueueEvents(...args)
      },
    }),
  } as unknown as SampledQueue

  const interval = pick([5, 20, 60, 60, 60, 60, 180]) * 1_000
  const calm = chance(0.6)
  const wrong: string[] = []
  const undecided = new Map<string, number>()
  const counts = { polls: 0, certain: 0, fired: 0, scans: 0 }
  let stored: unknown = null
  let cursor: CursorState | null = null
  let watchedFrom = 0
  let slowest = interval
  pass(before * MINUTE_MS + int(0, 59_000))
  if (chance(0.2)) {
    // A cursor that an earlier release has left, which kept no history.
    const { failed, completed } = await queue.getJobCounts()
    cursor = {
      lastCheckedAt: new Date(now),
      lastFailedCount: failed,
      lastCompletedCount: completed,
    }
    pass(interval)
  }
  while (now < START + minutes * MINUTE_MS) {
    const previous = restoreHistory(JSON.parse(JSON.stringify(stored)))
    const readAt = now
    const sampled = await readQueueSnapshot(slow, 'orders', 'Redis', {
      plan,
      newestFailure: previous?.newestFailure ?? null,
    })
    pass(next() * lag)
    const capturedAt = new Date(now)
    watchedFrom ||= now
    // Between polls that came late, but not too late, jobs belong to the later one.
    const elapsed = cursor ? now - cursor.lastCheckedAt.getTime() : 0
    if (elapsed <= longestPoll(interval)) slowest = Math.max(slowest, elapsed)
    const history = advanceHistory({
      previous,
      cursor,
      snapshot: sampled,
      capturedAt,
      plan,
      pollIntervalMs: interval,
    })
    const snapshot = await confirmWithEvents(
      slow,
      { ...sampled, history },
      rules,
      capturedAt,
      plan,
      createScanBudget()
    )
    if (!snapshot.history) throw new Error('No history')
    const seenAt = now
    stored = serializeHistory(snapshot.history)
    counts.polls += 1
    for (const item of rules) {
      const { triggered, available } = evaluateRule(item, snapshot, cursor, capturedAt)
      const config = item.config as Record<string, number>
      const length = (config.windowMinutes ?? config.stalledMinutes ?? 0) * MINUTE_MS
      const start = capturedAt.getTime() - length
      if (triggered) counts.fired += 1
      if (available === false) {
        const count = (undecided.get(item.type) ?? 0) + 1
        undecided.set(item.type, count)
        // With events for the whole window and no gap, only jobs of the last seconds are open.
        if (
          calm &&
          options.maxEvents > 1_000 &&
          capturedAt.getTime() - watchedFrom > length + 2 * interval &&
          count > 3 + 2_000 / interval
        ) {
          wrong.push(`${item.type} undecided ${count} times at ${counts.polls}`)
        }
        continue
      }
      counts.certain += 1
      undecided.set(item.type, 0)
      // What the docs promise: to the minute, and within a tenth for long windows or fast polls.
      const fuzz =
        (interval < MINUTE_MS
          ? Math.max(interval, length / 10)
          : slowest - 30_000 + (length > 20 * MINUTE_MS ? length / 10 : 0)) +
        (item.type === 'queue_stalled' ? interval : 0) +
        2 * lag +
        2_000
      const starts = [start - fuzz, start, start + fuzz]
      for (const { at } of jobs) if (Math.abs(at - start) <= fuzz) starts.push(at, at - 1)
      const ends = [readAt - 1, seenAt]
      for (const { at } of jobs) if (at >= readAt - 1 && at <= seenAt) ends.push(at)
      const pairs = (times: number[], apart: number) =>
        times.flatMap((failed) =>
          times
            .filter((completed) => Math.abs(completed - failed) <= apart)
            .map((completed) => ({ failed, completed }))
        )
      const isTrue =
        starts.some((at) =>
          ends.some(
            (end) =>
              meets(item, jobs, { failed: at, completed: at }, { failed: end, completed: end }) ===
              triggered
          )
        ) ||
        pairs(starts, 2 * lag).some((from) =>
          pairs(ends, 2 * lag).some((to) => meets(item, jobs, from, to) === triggered)
        )
      if (!isTrue) {
        const inside = jobs.filter(({ at }) => at > start && at <= capturedAt.getTime())
        const failed = inside.filter(({ kind }) => kind === 'failed').length
        wrong.push(
          `${item.type} ${JSON.stringify(item.config)} says ${triggered} at poll ${counts.polls}: really ${failed} failed, ${inside.length - failed} completed; ${JSON.stringify(evaluateRule(item, snapshot, cursor, capturedAt).context)}`
        )
      }
    }
    cursor = {
      lastCheckedAt: capturedAt,
      lastFailedCount: snapshot.jobCounts.failed,
      lastCompletedCount: snapshot.jobCounts.completed,
    }
    // The next poll, or a monitor that was not running for a while.
    pass(!calm && chance(0.05) ? int(2, 12) * MINUTE_MS : interval + int(0, 400))
  }
  counts.scans = queue.scans
  return { wrong, counts, about: JSON.stringify({ ...options, interval, lag }) }
}

describe('certain verdicts', () => {
  afterEach(() => {
    setSystemTime()
  })

  it('are never wrong, and come in time', async () => {
    const problems: string[] = []
    const total = { polls: 0, certain: 0, fired: 0, scans: 0 }
    for (let seed = FIRST; seed < FIRST + RUNS; seed += 1) {
      const { wrong, counts, about } = await run(seed)
      for (const key of Object.keys(total) as Array<keyof typeof total>) total[key] += counts[key]
      if (wrong.length > 0) problems.push(`seed ${seed} ${about} (${wrong.length}): ${wrong[0]}`)
    }
    console.log(total, `${problems.length} of ${RUNS} runs with problems`)
    expect(problems.slice(0, 12)).toEqual([])
    expect(total.fired).toBeGreaterThan(RUNS)
  }, 120_000)
})
