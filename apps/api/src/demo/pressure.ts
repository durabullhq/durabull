import { readFileSync } from 'node:fs'
import { totalmem } from 'node:os'

const MB = 1024 * 1024
const LAG_PROBE_MS = 500
/** Weight of the newest probe. About the last ten seconds count. */
const LAG_SMOOTHING = 0.05
/** One long pause, such as a machine that was suspended, says nothing about the load. */
const LONGEST_COUNTED_PAUSE_MS = 2_000

/** Visitors with a running demo keep it, but nobody new gets one. */
const ADMIT_BELOW_SHARE = 0.7
/** Customers come first: before the platform stops the whole server or it crawls, all demos end. */
const END_ALL_ABOVE_SHARE = 0.85
const ADMIT_BELOW_LAG_MS = 120
/** Only reached when the server is behind for many seconds. */
const END_ALL_ABOVE_LAG_MS = 500

const CGROUP_LIMITS = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']

/** What the container may use. Without a limit it is the memory of the machine. */
export function readMemoryLimit(read = (path: string) => readFileSync(path, 'utf8')): number {
  const machine = totalmem()
  for (const path of CGROUP_LIMITS) {
    try {
      const limit = Number(read(path).trim())
      // "max" is not a number, and cgroup v1 writes a huge one instead.
      if (Number.isFinite(limit) && limit > 0) return Math.min(limit, machine)
    } catch {
      // Not on this platform.
    }
  }
  return machine
}

export type Pressure = 'none' | 'tight' | 'critical'

export function judgePressure(input: {
  usedBytes: number
  limitBytes: number
  lagMs: number
}): Pressure {
  const share = input.usedBytes / input.limitBytes
  if (share > END_ALL_ABOVE_SHARE || input.lagMs > END_ALL_ABOVE_LAG_MS) return 'critical'
  return share > ADMIT_BELOW_SHARE || input.lagMs > ADMIT_BELOW_LAG_MS ? 'tight' : 'none'
}

/** The average after one more probe, which came `lateMs` after it was due. */
export function smoothLag(averageMs: number, lateMs: number): number {
  const counted = Math.min(Math.max(0, lateMs), LONGEST_COUNTED_PAUSE_MS)
  return averageMs + (counted - averageMs) * LAG_SMOOTHING
}

/** Watches what the demo takes away from everybody else on this server. */
export class PressureGauge {
  readonly limitBytes: number
  private lagMs = 0
  private storeBytes = 0
  private expectedAt = 0
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(limitBytes = readMemoryLimit()) {
    this.limitBytes = limitBytes
  }

  start(): void {
    this.expectedAt = performance.now() + LAG_PROBE_MS
    this.timer = setInterval(() => {
      this.lagMs = smoothLag(this.lagMs, performance.now() - this.expectedAt)
      this.expectedAt = performance.now() + LAG_PROBE_MS
    }, LAG_PROBE_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** The KV store is a process of its own, so it reports its memory itself. */
  setStoreBytes(bytes: number): void {
    this.storeBytes = bytes
  }

  read(): Pressure {
    return judgePressure({
      usedBytes: process.memoryUsage.rss() + this.storeBytes,
      limitBytes: this.limitBytes,
      lagMs: this.lagMs,
    })
  }

  describe(): string {
    const used = Math.round((process.memoryUsage.rss() + this.storeBytes) / MB)
    return `${used} of ${Math.round(this.limitBytes / MB)} MB, ${Math.round(this.lagMs)} ms behind`
  }
}
