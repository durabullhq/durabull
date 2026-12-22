import { CONTAINER_PORT, READY_PATH } from './contract'

/** Storage key for the fingerprint of the configuration the container was started with. */
const FINGERPRINT_KEY = 'container-fingerprint'
const SIGTERM = 15

export interface ContainerSpec {
  image: string
  env: Record<string, string>
  instance: ContainerStartResources
}

export interface LifecycleTimings {
  /** How long starting may take, including image download and migrations. */
  startMs: number
  /** How long one request waits for a container before it is answered with an error. */
  waitMs: number
  readyPollMs: number
  /** How long one readiness probe may take. */
  probeMs: number
  /** How long requests in progress may take before a planned stop. */
  drainMs: number
  /** How long the process may take to exit after SIGTERM. */
  stopMs: number
  /** Pause after giving up on a container that keeps exiting; doubles up to `maxPauseMs`. */
  pauseMs: number
  maxPauseMs: number
}

export const DEFAULT_TIMINGS: LifecycleTimings = {
  startMs: 90_000,
  waitMs: 30_000,
  readyPollMs: 100,
  probeMs: 10_000,
  drainMs: 10_000,
  stopMs: 10_000,
  pauseMs: 5_000,
  maxPauseMs: 60_000,
}

/** Consecutive failed probes after which a running container counts as hung. */
const MAX_FAILED_PROBES = 3
/** Consecutive exits before becoming ready after which starting is paused. */
const MAX_FAILED_STARTS = 3
/** Times in a row that `startMs` may pass before a container that never got ready is replaced. */
const MAX_SLOW_STARTS = 3

export class ContainerUnavailableError extends Error {
  override name = 'ContainerUnavailableError'
}

/** There is nothing to retry right now: the full wait is over, or starting keeps failing. */
export class ContainerNotReadyError extends ContainerUnavailableError {
  override name = 'ContainerNotReadyError'
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function within<T>(work: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      work,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Survives restarts of the Durable Object, which the container does too. */
export type LifecycleStorage = Pick<DurableObjectStorage, 'get' | 'put' | 'sync'>

/** A digest, because the environment contains secrets that must not be stored. */
export async function fingerprint(spec: ContainerSpec): Promise<string> {
  const canonical = JSON.stringify([
    spec.image,
    Object.entries(spec.env).sort(([a], [b]) => (a < b ? -1 : 1)),
    spec.instance.vcpu,
    spec.instance.memoryMib,
    spec.instance.diskMb,
  ])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Keeps exactly one container running with the current configuration.
 *
 * With Cloudflare's `durable_object` scheduling policy a deployment never
 * touches a running container: it keeps its old image and environment until
 * this code replaces it. Requests that arrive while there is no ready container
 * wait for it instead of failing.
 */
export class ContainerLifecycle {
  readonly #container: Container
  readonly #storage: LifecycleStorage
  readonly #spec: () => ContainerSpec
  readonly #timings: LifecycleTimings
  readonly #onExit: (reason: string) => void

  #ready = false
  #transition: Promise<void> | null = null
  /** Settles when the current container exits. Null while none is being watched. */
  #exited: Promise<string> | null = null
  #failedProbes = 0
  /** Times in a row that starting was given up, and when to try again. */
  #pauses = 0
  #retryAt = 0
  #slowStarts = 0
  readonly #active = new Set<Promise<unknown>>()

  constructor(options: {
    container: Container
    storage: LifecycleStorage
    spec: () => ContainerSpec
    /** Called when a container exits without having been asked to. */
    onExit?: (reason: string) => void
    timings?: Partial<LifecycleTimings>
  }) {
    this.#container = options.container
    this.#storage = options.storage
    this.#spec = options.spec
    this.#timings = { ...DEFAULT_TIMINGS, ...options.timings }
    this.#onExit = options.onExit ?? (() => {})
  }

  get running(): boolean {
    return this.#container.running
  }

  /** Forward a request once a container with the current configuration is ready. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    // The container speaks plain HTTP; TLS ends at Cloudflare.
    url.protocol = 'http:'
    // Only requests without side effects may be sent twice.
    const replayable = request.method === 'GET' || request.method === 'HEAD'

    for (let attempt = 1; ; attempt += 1) {
      if ((await within(this.ensureReady(), this.#timings.waitMs)) === 'timeout') {
        throw new ContainerNotReadyError('The container is still starting')
      }
      const forwarded = this.#container
        .getTcpPort(CONTAINER_PORT)
        .fetch(new Request(new Request(url, request), { redirect: 'manual' }))
      this.#active.add(forwarded)
      try {
        return await forwarded
      } catch (error) {
        if (request.signal?.aborted) throw error
        // Look again before the next request: the process may be gone.
        this.#ready = false
        if (!replayable || attempt >= 2) {
          throw new ContainerUnavailableError('The container dropped the connection', {
            cause: error,
          })
        }
      } finally {
        this.#active.delete(forwarded)
      }
    }
  }

  /** Resolves when a container with the current configuration accepts requests. */
  async ensureReady(): Promise<void> {
    if (this.#ready && this.#container.running) return
    if (!this.#transition && Date.now() < this.#retryAt) {
      throw new ContainerNotReadyError('The container keeps exiting; the next start is delayed')
    }
    await (this.#transition ?? this.#exclusively(() => this.#converge()))
  }

  /** Periodic check: start what should run and replace what hangs. */
  async check(): Promise<void> {
    await this.ensureReady()
    if (await this.#probe(this.#timings.probeMs)) {
      this.#failedProbes = 0
      return
    }
    this.#failedProbes += 1
    if (this.#failedProbes < MAX_FAILED_PROBES) return
    console.error(`[container] Unresponsive ${this.#failedProbes} times in a row; restarting`)
    this.#failedProbes = 0
    await this.#exclusively(async () => {
      await this.#halt()
      await this.#converge()
    })
  }

  /** Resolves once no container is running. */
  async stop(): Promise<void> {
    await this.#exclusively(() => this.#halt())
  }

  /** Starting, stopping and replacing never overlap; requests wait for the outcome. */
  async #exclusively(work: () => Promise<void>): Promise<void> {
    while (this.#transition) await this.#transition.catch(() => {})
    this.#transition = work().finally(() => {
      this.#transition = null
    })
    return this.#transition
  }

  /**
   * Finish requests in progress, let the process close its connections, and only
   * then remove it, so two containers never own the background jobs at once.
   */
  async #halt(): Promise<void> {
    this.#ready = false
    if (!this.#container.running) return
    await within(Promise.allSettled([...this.#active]), this.#timings.drainMs)

    const exited = this.#watch()
    this.#exited = null
    try {
      this.#container.signal(SIGTERM)
    } catch {
      // Already exiting.
    }
    if ((await within(exited, this.#timings.stopMs)) === 'timeout') {
      console.warn('[container] Did not exit after SIGTERM; removing it')
      await this.#container.destroy()
    }
  }

  async #converge(): Promise<void> {
    const spec = this.#spec()
    const wanted = await fingerprint(spec)

    if (this.#container.running) {
      if ((await this.#storage.get<string>(FINGERPRINT_KEY)) !== wanted) {
        console.log('[container] Configuration changed; replacing the running container')
        await this.#halt()
      }
    }

    const deadline = Date.now() + this.#timings.startMs
    let backoffMs = 250
    let failedStarts = 0
    while (Date.now() < deadline) {
      if (!this.#container.running) {
        console.log(`[container] Starting ${spec.image}`)
        // Written first: if this object dies in between, the worst case is one extra restart.
        await this.#storage.put(FINGERPRINT_KEY, wanted)
        await this.#storage.sync()
        this.#container.start({
          image: spec.image,
          env: spec.env,
          instance: spec.instance,
          enableInternet: true,
        })
      }
      if ((await this.#untilReadyOrExited(this.#watch(), deadline)) === 'ready') {
        this.#ready = true
        this.#failedProbes = 0
        this.#pauses = 0
        this.#slowStarts = 0
        return
      }
      if (!this.#container.running && ++failedStarts >= MAX_FAILED_STARTS) {
        const pauseMs = Math.min(this.#timings.pauseMs * 2 ** this.#pauses, this.#timings.maxPauseMs)
        this.#pauses += 1
        this.#retryAt = Date.now() + pauseMs
        throw new ContainerNotReadyError(
          `The container exited ${failedStarts} times while starting; next try in ${pauseMs / 1000} s`
        )
      }
      await sleep(backoffMs)
      backoffMs *= 2
    }
    // It may be busy with a long migration, so it gets more time before it counts as stuck.
    this.#slowStarts += 1
    if (this.#slowStarts >= MAX_SLOW_STARTS) {
      console.error('[container] Never became ready; removing it')
      this.#slowStarts = 0
      await this.#halt()
    }
    throw new ContainerNotReadyError('The container did not become ready in time')
  }

  async #untilReadyOrExited(exited: Promise<string>, deadline: number): Promise<'ready' | 'not'> {
    let gone = false
    void exited.then(() => {
      gone = true
    })
    while (!gone && Date.now() < deadline) {
      if (await this.#probe(Math.min(this.#timings.probeMs, 2_000))) return 'ready'
      await sleep(this.#timings.readyPollMs)
    }
    return 'not'
  }

  async #probe(timeoutMs: number): Promise<boolean> {
    const controller = new AbortController()
    try {
      const response = await within(
        this.#container
          .getTcpPort(CONTAINER_PORT)
          .fetch(`http://container${READY_PATH}`, { signal: controller.signal }),
        timeoutMs
      )
      if (response === 'timeout') return false
      await response.body?.cancel()
      return response.ok
    } catch {
      return false
    } finally {
      controller.abort()
    }
  }

  /** Observe the running container; resolves with the reason once it exits. */
  #watch(): Promise<string> {
    if (this.#exited) return this.#exited
    const exited: Promise<string> = this.#container.monitor().then(
      () => 'exit 0',
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    )
    this.#exited = exited
    void exited.then((reason) => {
      // A planned stop detaches itself first, so only surprises end up here.
      if (this.#exited !== exited) return
      this.#exited = null
      this.#ready = false
      console.error(`[container] Exited unexpectedly: ${reason}`)
      this.#onExit(reason)
    })
    return exited
  }
}
