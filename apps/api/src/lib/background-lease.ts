import { randomUUID } from 'node:crypto'
import type { BackgroundFence } from '@durabull/dal'

/**
 * Lets exactly one of several running releases work on the background jobs.
 *
 * During a deploy the old and the new process run side by side for as long as the host likes: a
 * release that is slow to become healthy overlaps for minutes, one that never does leaves the
 * old one in charge. So nobody waits for a fixed time. The owner renews a lease in the database
 * and gives it back once its work is drained; the other process keeps asking for it. If the
 * owner crashes, the lease runs out.
 *
 * An owner that was paused can wake up after its lease went to somebody else. It is stopped
 * twice: `isCurrent()` compares two clocks before each piece of work, and claims carry
 * `fence()`, which the database checks in the claiming statement itself.
 */
export interface BackgroundLeaseStore {
  acquire(holder: string, ttlMs: number): Promise<number | null>
  renew(holder: string, epoch: number, ttlMs: number): Promise<boolean>
  release(holder: string, epoch: number): Promise<void>
}

export interface BackgroundLeaseOptions {
  store: BackgroundLeaseStore
  /** Starts the jobs. Tried again while the lease lasts if it fails. */
  start: () => Promise<unknown>
  /** Stops the timers of the jobs. Work in progress ends at its next `isCurrent()` check. */
  stop: () => void
  /** How long the jobs rest at most after the owner crashed. */
  ttlMs?: number
  renewEveryMs?: number
  /** How often a process without the lease asks for it, and how soon a failed renewal is repeated. */
  retryMs?: number
  /** The owner stops this long before the database would hand the lease on. */
  marginMs?: number
  log?: (message: string) => void
  warn?: (message: string, error?: unknown) => void
}

export interface BackgroundLeaseHandle {
  isCurrent: () => boolean
  fence: () => BackgroundFence
  /** Stops the jobs and lets the next process have them. Call it once their work is drained. */
  release: () => Promise<void>
  /** Stops the jobs without giving the lease back, for work that could not be drained. */
  abandon: () => void
}

/** No lease ever has this epoch, so nothing can be claimed with it. */
const NO_EPOCH = 0

export function keepBackgroundLease(options: BackgroundLeaseOptions): BackgroundLeaseHandle {
  const {
    store,
    ttlMs = 60_000,
    renewEveryMs = 20_000,
    retryMs = 5_000,
    marginMs = 5_000,
  } = options
  const log = options.log ?? console.log
  const warn = options.warn ?? console.warn
  const holder = randomUUID()

  let epoch = NO_EPOCH
  // Two clocks, because each has a blind spot: the monotonic one may stand still while the
  // machine is suspended, and the wall clock can be set back.
  let monotonicDeadline = 0
  let wallDeadline = 0
  let ended = false
  let waiting = false
  let starting: Promise<void> = Promise.resolve()
  let nextTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined

  const isCurrent = () =>
    !ended &&
    epoch !== NO_EPOCH &&
    performance.now() < monotonicDeadline &&
    Date.now() < wallDeadline

  /** Counts from before the request was sent, so this never outlasts the database's view. */
  function extend(sentMonotonic: number, sentWall: number) {
    monotonicDeadline = sentMonotonic + ttlMs - marginMs
    wallDeadline = sentWall + ttlMs - marginMs
    clearTimeout(expiryTimer)
    expiryTimer = setTimeout(
      () => lose('could not be renewed in time'),
      Math.max(0, monotonicDeadline - performance.now())
    )
  }

  function lose(reason: string) {
    if (epoch === NO_EPOCH) return
    epoch = NO_EPOCH
    clearTimeout(expiryTimer)
    options.stop()
    warn(`[background] The lease for the jobs ${reason}; stopped them`)
  }

  /** One start at a time, and none that outlives the lease it was made for. */
  function startJobs(mine: number) {
    starting = starting.then(async () => {
      while (epoch === mine && isCurrent()) {
        try {
          await options.start()
          if (epoch !== mine) options.stop()
          return
        } catch (error) {
          warn('[background] Could not start the jobs; trying again:', error)
          await new Promise((resolve) => setTimeout(resolve, retryMs))
        }
      }
    })
  }

  async function step(): Promise<number> {
    const sentMonotonic = performance.now()
    const sentWall = Date.now()
    if (epoch !== NO_EPOCH) {
      const mine = epoch
      const renewed = await within(retryMs * 2, store.renew(holder, mine, ttlMs))
      if (epoch !== mine) return 0
      if (renewed) {
        extend(sentMonotonic, sentWall)
        return renewEveryMs
      }
      lose('went to another process or ran out')
      return 0
    }

    const acquired = await within(retryMs * 2, store.acquire(holder, ttlMs))
    if (ended) return 0
    if (acquired === null) {
      if (!waiting) log('[background] Another process runs the jobs; waiting for it to finish')
      waiting = true
      return retryMs
    }
    waiting = false
    epoch = acquired
    extend(sentMonotonic, sentWall)
    log(`[background] This process runs the jobs now (lease ${acquired})`)
    startJobs(acquired)
    return renewEveryMs
  }

  async function run() {
    let delay = retryMs
    try {
      delay = await step()
    } catch (error) {
      // The jobs carry on until the deadline: the database may only be restarting.
      warn('[background] Could not reach the database for the job lease:', error)
    }
    if (!ended) nextTimer = setTimeout(() => void run(), delay)
  }
  void run()

  function end(): number {
    const last = epoch
    ended = true
    epoch = NO_EPOCH
    clearTimeout(nextTimer)
    clearTimeout(expiryTimer)
    if (last !== NO_EPOCH) options.stop()
    return last
  }

  return {
    isCurrent,
    fence: () => ({ epoch }),
    abandon: () => void end(),
    release: async () => {
      const last = end()
      if (last !== NO_EPOCH) await store.release(holder, last)
    },
  }
}

async function within<T>(timeoutMs: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`No answer within ${timeoutMs} ms`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
