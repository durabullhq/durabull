/**
 * Moves from one release to the next without an interruption. Two slots, each with its own
 * container, take turns:
 *
 *   1. The new release starts in the idle slot while the old one keeps serving.
 *   2. Once it is healthy, all new requests go to it.
 *   3. The old one finishes the requests it has and exits.
 *   4. Only then does the new one take over the background jobs, which must never have
 *      two owners.
 *
 * A release that does not become healthy is discarded, and nothing changes for users.
 * Every step is stored first and can be repeated, because Cloudflare may restart this
 * code at any point.
 */

/** From the Worker's version metadata. The timestamp is when the version was created. */
export interface Release {
  id: string
  timestamp: string
}

/**
 * What the rollout asks of a slot. The slot that is being replaced still runs the previous
 * release's code, so changes here have to stay compatible with it.
 */
export interface SlotControl {
  /** What this slot would run if it were started now. */
  describe(): Promise<{ release: string; missing: string[] }>
  /** Start the current release from scratch; resolves once it is healthy and accepts requests. */
  prepare(): Promise<void>
  /** Take over the background jobs. Safe to repeat. */
  activate(): Promise<void>
  /** Send new requests to `successor`, finish the others, then stop. Safe to repeat. */
  retire(successor: string): Promise<void>
  /** Stop without a successor. */
  stop(): Promise<void>
  /** Restart the container if it is gone or hangs. */
  check(): Promise<void>
}

export interface RolloutStorage {
  get<T>(key: string): Promise<T | undefined>
  put(entries: Record<string, unknown>): Promise<void>
  getAlarm(): Promise<number | null>
  setAlarm(at: number): Promise<void>
  deleteAlarm(): Promise<void>
}

interface Serving {
  slot: string
  release: string
  /** False until the previous container is gone and the background jobs have moved. */
  settled: boolean
  previous: string | null
}

interface Progress {
  attempts: number
  waits: number
  gaveUp: boolean
}

export type RolloutState = 'live' | 'rolling' | 'failed'

export interface RolloutTimings {
  /** How long a request waits while no container serves at all. */
  waitMs: number
  pollMs: number
  /** Pause after a failed attempt; doubles with every further one. */
  retryMs: number
  /** Pauses while a slot still has the previous release's code: the first, then the others. */
  propagationMs: number
  reloadMs: number
  /** How long an older release has to be the only one asking before it counts as a rollback. */
  rollbackMs: number
}

export const DEFAULT_ROLLOUT_TIMINGS: RolloutTimings = {
  waitMs: 30_000,
  pollMs: 100,
  retryMs: 15_000,
  propagationMs: 3_000,
  // An object that was just used needs a moment without requests to load new code.
  reloadMs: 20_000,
  rollbackMs: 60_000,
}

export const MAX_ATTEMPTS = 3
const MAX_RELOAD_WAITS = 60
const NO_PROGRESS: Progress = { attempts: 0, waits: 0, gaveUp: false }

class NotReloadedError extends Error {}
/** Trying again cannot help; it takes another release. */
class IncompleteReleaseError extends Error {}

export interface SlotChoice {
  slots: [string, string]
  /** False if nothing could be measured. Such a choice is only good for the moment. */
  measured: boolean
}

export class Rollout {
  readonly #storage: RolloutStorage
  readonly #slot: (name: string) => SlotControl
  readonly #chooseSlots: () => Promise<SlotChoice>
  readonly #timings: RolloutTimings

  constructor(options: {
    storage: RolloutStorage
    slot: (name: string) => SlotControl
    /** Called until it could measure; that answer is kept. */
    chooseSlots: () => Promise<SlotChoice>
    timings?: Partial<RolloutTimings>
  }) {
    this.#storage = options.storage
    this.#slot = options.slot
    this.#chooseSlots = options.chooseSlots
    this.#timings = { ...DEFAULT_ROLLOUT_TIMINGS, ...options.timings }
  }

  /** The slot that serves requests, or null if there is none. Every Worker names its release. */
  async route(release: Release): Promise<string | null> {
    await this.#notice(release)
    const deadline = Date.now() + this.#timings.waitMs
    for (;;) {
      const serving = await this.#serving()
      if (serving) return serving.slot
      if ((await this.#progress()).gaveUp || Date.now() >= deadline) return null
      await new Promise((resolve) => setTimeout(resolve, this.#timings.pollMs))
    }
  }

  async state(release: Release): Promise<RolloutState> {
    await this.#notice(release)
    const serving = await this.#serving()
    if (serving?.release === release.id && serving.settled) return 'live'
    const target = await this.#storage.get<Release | null>('target')
    return target?.id === release.id && (await this.#progress()).gaveUp ? 'failed' : 'rolling'
  }

  /** From the cron trigger, in case an alarm was lost or nobody asked since a deployment. */
  async check(release: Release): Promise<void> {
    await this.#notice(release)
    const serving = await this.#serving()
    if (serving?.settled) await this.#slot(serving.slot).check()
  }

  /** Stops everything, for handing over to another platform. A later release starts again. */
  async fence(release: Release): Promise<void> {
    const serving = await this.#serving()
    const slots = new Set((await this.#storage.get<[string, string]>('slots')) ?? [])
    for (const name of [serving?.slot, serving?.previous]) if (name) slots.add(name)
    await this.#storage.put({
      fencedAt: release.timestamp,
      target: null,
      serving: null,
      progress: NO_PROGRESS,
    })
    await this.#storage.deleteAlarm()
    await Promise.all([...slots].map((name) => this.#slot(name).stop()))
  }

  /** Runs in the alarm: moves towards the newest release and plans the next try if it fails. */
  async advance(): Promise<void> {
    const target = await this.#storage.get<Release | null>('target')
    if (!target) return
    let failure: unknown = null
    try {
      await this.#advance(target)
    } catch (error) {
      failure = error ?? new Error('Unknown failure')
    }

    const newest = await this.#storage.get<Release | null>('target')
    if (!newest) return
    if (newest.id !== target.id) return this.#storage.setAlarm(Date.now())
    if (!failure) return this.#storage.put({ progress: NO_PROGRESS })

    const reason = failure instanceof Error ? failure.message : String(failure)
    const { retryMs, propagationMs, reloadMs } = this.#timings
    const progress = await this.#progress()
    const serving = await this.#serving()
    if (serving && !serving.settled) {
      // Users are served, but the background jobs have no owner yet: never give up on that.
      console.error(`[rollout] ${serving.release} serves, but could not settle: ${reason}`)
      return this.#storage.setAlarm(Date.now() + retryMs)
    }
    if (failure instanceof NotReloadedError && progress.waits < MAX_RELOAD_WAITS) {
      await this.#storage.put({ progress: { ...progress, waits: progress.waits + 1 } })
      return this.#storage.setAlarm(Date.now() + (progress.waits === 0 ? propagationMs : reloadMs))
    }
    const attempts =
      failure instanceof IncompleteReleaseError ? MAX_ATTEMPTS : progress.attempts + 1
    const gaveUp = attempts >= MAX_ATTEMPTS
    await this.#storage.put({ progress: { ...progress, attempts, gaveUp } })
    if (gaveUp) {
      console.error(
        `[rollout] Gave up on ${target.id}: ${reason}. ` +
          (serving ? `${serving.release} keeps serving.` : 'Nothing is serving.')
      )
      return
    }
    console.warn(`[rollout] Attempt ${attempts} for ${target.id} failed: ${reason}`)
    await this.#storage.setAlarm(Date.now() + retryMs * 2 ** (attempts - 1))
  }

  async #serving(): Promise<Serving | null> {
    return (await this.#storage.get<Serving | null>('serving')) ?? null
  }

  async #progress(): Promise<Progress> {
    return (await this.#storage.get<Progress>('progress')) ?? NO_PROGRESS
  }

  async #notice(release: Release): Promise<void> {
    const fencedAt = await this.#storage.get<string>('fencedAt')
    if (fencedAt && !(Date.parse(release.timestamp) > Date.parse(fencedAt))) return

    const target = await this.#storage.get<Release | null>('target')
    if (target?.id !== release.id) {
      if (target && !(await this.#supersedes(release, target))) return
      await this.#storage.put({ target: release, progress: NO_PROGRESS, contender: null })
      await this.#storage.setAlarm(Date.now())
      return
    }
    if (await this.#storage.get('contender')) await this.#storage.put({ contender: null })

    const serving = await this.#serving()
    if (serving?.release === target.id && serving.settled) return
    if ((await this.#storage.getAlarm()) !== null) return
    const { gaveUp } = await this.#progress()
    if (!gaveUp) return this.#storage.setAlarm(Date.now())
    // A failed release stays failed, unless there is nothing else that could serve. Then it is
    // tried again from time to time, and requests are answered with an error meanwhile.
    if (!serving) await this.#storage.setAlarm(Date.now() + this.#timings.retryMs)
  }

  /**
   * While a deployment spreads, Workers of the previous version still ask as well. After
   * going back to an earlier version, on the other hand, it is the only one that asks.
   */
  async #supersedes(release: Release, target: Release): Promise<boolean> {
    if (Date.parse(release.timestamp) > Date.parse(target.timestamp)) return true
    const contender = await this.#storage.get<{ id: string; since: number } | null>('contender')
    if (contender?.id !== release.id) {
      await this.#storage.put({ contender: { id: release.id, since: Date.now() } })
      return false
    }
    return Date.now() - contender.since >= this.#timings.rollbackMs
  }

  async #advance(target: Release): Promise<void> {
    let serving = await this.#serving()
    // Interrupted earlier: finish moving before starting anything new.
    if (serving && !serving.settled) serving = await this.#settle(serving)
    if (serving?.release === target.id) return

    let slots = await this.#storage.get<[string, string]>('slots')
    if (!slots) {
      const choice = await this.#chooseSlots()
      slots = choice.slots
      if (choice.measured) await this.#storage.put({ slots })
    }
    const name = slots.find((slot) => slot !== serving?.slot) ?? slots[0]
    const idle = this.#slot(name)

    const next = await idle.describe()
    if (next.release !== target.id) {
      throw new NotReloadedError(`${name} still has the code of ${next.release}`)
    }
    if (next.missing.length > 0) {
      throw new IncompleteReleaseError(`Missing ${next.missing.join(', ')}`)
    }

    console.log(`[rollout] Starting ${target.id} in ${name}`)
    await idle.prepare()
    if (!(await this.#storage.get<Release | null>('target'))) {
      await idle.stop()
      throw new Error('Fenced while starting')
    }
    const started = {
      slot: name,
      release: target.id,
      settled: false,
      previous: serving?.slot ?? null,
    }
    await this.#storage.put({ serving: started })
    console.log(`[rollout] ${target.id} is healthy and serving`)
    await this.#settle(started)
  }

  async #settle(serving: Serving): Promise<Serving> {
    if (serving.previous) await this.#slot(serving.previous).retire(serving.slot)
    await this.#slot(serving.slot).activate()
    const settled = { ...serving, settled: true, previous: null }
    // Fencing may have come in between, and must win.
    if (await this.#serving()) await this.#storage.put({ serving: settled })
    return settled
  }
}

/**
 * The two candidates closest to the database. Cloudflare picks a data center when an object
 * is created and never moves it, and every request makes several queries.
 */
export async function chooseNearest(
  candidates: string[],
  latencyOf: (name: string) => Promise<number | null>
): Promise<SlotChoice> {
  const candidatesByLatency = await Promise.all(
    candidates.map(async (name) => ({
      name,
      ms: (await latencyOf(name).catch(() => null)) ?? Number.POSITIVE_INFINITY,
    }))
  )
  candidatesByLatency.sort((a, b) => (a.ms === b.ms ? 0 : a.ms - b.ms))
  const [first, second] = candidatesByLatency
  if (!first || !second) throw new Error('At least two candidates are needed')
  const latencies = candidatesByLatency.map(({ ms }) => ms)
  console.log(`[rollout] Milliseconds to the database: ${latencies.join(', ')}`)
  return { slots: [first.name, second.name], measured: Number.isFinite(second.ms) }
}
