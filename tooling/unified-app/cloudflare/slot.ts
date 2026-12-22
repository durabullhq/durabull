import { type ContainerStatus, HOLD_BACKGROUND_KEY } from './contract'
import {
  collectContainerEnv,
  containerInstance,
  isContainerFenced,
  missingSettings,
  shouldKeepContainerAwake,
} from './env-allowlist'
import { ContainerLifecycle, ContainerNotReadyError, type LifecycleTimings } from './lifecycle'
import type { Release, SlotControl } from './rollout'

const CHECK_INTERVAL_MS = 60_000
/** Without this the container would stop shortly after the last request. */
const INACTIVITY_MS = 15 * 60_000
/** How long filling the demo with data may hold up a release. */
const DEMO_WAIT_MS = 60_000

export const RESTARTING = 'The service is restarting. Please retry in a few seconds.'

export function unavailable(message: string): Response {
  return Response.json(
    { error: message },
    { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '2' } }
  )
}

/** Survives restarts of the Durable Object, which the container does too. */
interface SlotState {
  /** Whether this slot answers requests with its own container. */
  open: boolean
  /** Whether the background jobs belong to this slot. */
  active: boolean
  /** Who answers instead while this slot is closed. */
  successor: string | null
  /** The release's image, because this object may load newer code than its container has. */
  image: string | null
}

const CLOSED: SlotState = { open: false, active: false, successor: null, image: null }

export type SlotStorage = Pick<
  DurableObjectStorage,
  'get' | 'put' | 'getAlarm' | 'setAlarm' | 'deleteAlarm'
>

/** One of the two places a release can run in. `Rollout` decides which one serves. */
export class Slot implements SlotControl {
  readonly #container: Container
  readonly #storage: SlotStorage
  readonly #env: Record<string, unknown>
  readonly #release: Release
  readonly #peer: (name: string) => { fetch(request: Request): Promise<Response> }
  readonly #lifecycle: ContainerLifecycle
  #state: SlotState

  static async load(options: {
    container: Container
    storage: SlotStorage
    env: Record<string, unknown>
    release: Release
    peer: (name: string) => { fetch(request: Request): Promise<Response> }
    waitUntil: (work: Promise<unknown>) => void
    timings?: Partial<LifecycleTimings>
  }): Promise<Slot> {
    const state = (await options.storage.get<SlotState>('slot')) ?? CLOSED
    const slot = new Slot(options, state)
    // This setting does not survive a restart of the object, unlike the container.
    if (options.container.running) await options.container.setInactivityTimeout(INACTIVITY_MS)
    await slot.#scheduleCheck()
    return slot
  }

  private constructor(options: Parameters<typeof Slot.load>[0], state: SlotState) {
    this.#container = options.container
    this.#storage = options.storage
    this.#env = options.env
    this.#release = options.release
    this.#peer = options.peer
    this.#state = state
    this.#lifecycle = new ContainerLifecycle({
      container: options.container,
      wanted: state.open,
      timings: options.timings,
      spec: (failedStarts) => ({
        // The last try uses the newest image, in case the older one is gone.
        image: (failedStarts < 2 ? this.#state.image : null) ?? this.#currentImage,
        env: { ...collectContainerEnv(this.#env), [HOLD_BACKGROUND_KEY]: 'true' },
        instance: containerInstance(this.#env),
      }),
      onReady: () => {
        options.waitUntil(this.#container.setInactivityTimeout(INACTIVITY_MS))
        // A container always starts without the background jobs. If this fails, `check` repeats it.
        if (this.#state.active) {
          options.waitUntil(
            this.#lifecycle.activate().catch((error) => {
              console.error('[slot] Could not hand over the background jobs:', error)
            })
          )
        }
      },
      onExit: () => {
        if (this.#keepAwake) options.waitUntil(this.#storage.setAlarm(Date.now()))
      },
    })
  }

  get #currentImage(): string {
    return this.#container.images.app ?? ''
  }

  get #keepAwake(): boolean {
    return this.#state.open && shouldKeepContainerAwake(this.#env)
  }

  async fetch(request: Request): Promise<Response> {
    if (!this.#state.open) {
      const { successor } = this.#state
      // Happens to a visitor whose route is older than the last time everything was stopped.
      if (!successor) throw new Error('This slot is closed')
      return this.#peer(successor).fetch(request)
    }
    try {
      return await this.#lifecycle.fetch(request)
    } catch (error) {
      // Answered here, because the Worker repeats reads that end in an exception. It should,
      // though, if this slot was closed meanwhile: the next try reaches the successor.
      if (!(error instanceof ContainerNotReadyError) || !this.#state.open) throw error
      console.error(`[container] ${error.message}`)
      return unavailable(RESTARTING)
    }
  }

  async describe(): Promise<{ release: string; missing: string[] }> {
    return { release: this.#release.id, missing: missingSettings(this.#env) }
  }

  async prepare(): Promise<void> {
    // Until this succeeds, requests that still arrive here go where they went before.
    const { successor } = this.#state
    await this.#save({ ...CLOSED, successor, image: this.#currentImage })
    try {
      await this.#lifecycle.start()
      await this.#verify()
    } catch (error) {
      await this.#lifecycle.stop()
      throw error
    }
    await this.#save({ ...this.#state, open: true, successor: null })
    await this.#scheduleCheck()
  }

  async activate(): Promise<void> {
    await this.#save({ ...this.#state, active: true })
    // One that is asleep gets them when it starts.
    if (this.#lifecycle.running) await this.#lifecycle.activate()
  }

  async retire(successor: string): Promise<void> {
    await this.#save({ ...CLOSED, successor })
    await this.#storage.deleteAlarm()
    await this.#lifecycle.stop()
  }

  async stop(): Promise<void> {
    await this.#save(CLOSED)
    await this.#storage.deleteAlarm()
    await this.#lifecycle.stop()
  }

  /** Watchdog. Runs every minute, and from the cron trigger in case the alarm was lost. */
  async check(): Promise<void> {
    if (!this.#keepAwake) return
    await this.#scheduleCheck()
    const status = await this.#lifecycle.check()
    if (status?.held && this.#state.active) await this.#lifecycle.activate()
    await this.#container.setInactivityTimeout(INACTIVITY_MS)
  }

  async alarm(): Promise<void> {
    try {
      await this.check()
    } catch (error) {
      console.error('[container] Check failed:', error)
    }
    // Set last as well: an alarm that is running does not count as scheduled.
    await this.#scheduleCheck()
  }

  /** Listening already implies migrations and keys are fine; this adds one real answer. */
  async #verify(): Promise<void> {
    const health = await this.#lifecycle.fetch(new Request('http://container/api/health'))
    await health.body?.cancel()
    if (!health.ok) throw new Error(`The health check answered ${health.status}`)

    const deadline = Date.now() + DEMO_WAIT_MS
    let status: ContainerStatus | null = await this.#lifecycle.status()
    while (status?.demo === 'starting' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      status = await this.#lifecycle.status()
    }
    if (!status) throw new Error('The container stopped answering')
  }

  async #save(state: SlotState): Promise<void> {
    this.#state = state
    await this.#storage.put('slot', state)
  }

  async #scheduleCheck(): Promise<void> {
    if (!this.#keepAwake || isContainerFenced(this.#env)) return
    if ((await this.#storage.getAlarm()) !== null) return
    await this.#storage.setAlarm(Date.now() + CHECK_INTERVAL_MS)
  }
}
