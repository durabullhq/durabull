import { DurableObject } from 'cloudflare:workers'
import { createSiteHandler } from '../../../apps/web/server/site'
import { workerFiles } from './assets'
import {
  collectContainerEnv,
  containerInstance,
  isContainerFenced,
  missingSettings,
  shouldKeepContainerAwake,
} from './env-allowlist'
import { ContainerLifecycle, ContainerNotReadyError } from './lifecycle'
import { createSurfaceSelector, surfaceSwitch } from './surface'

export interface Env {
  ASSETS: Fetcher
  DURABULL_APP: DurableObjectNamespace<DurabullContainer>
  DURABULL_MARKETING_HOSTS?: string
  DURABULL_CONTAINER_LOCATION?: string
  [key: string]: unknown
}

const CHECK_INTERVAL_MS = 60_000
/** Without this the container would stop shortly after the last request. */
const INACTIVITY_MS = 15 * 60_000

/**
 * Owns the one container that runs the API and all background jobs. There is
 * a single instance of this object (see `backend`), and it never runs more than
 * one container, because the background jobs must have exactly one owner.
 */
export class DurabullContainer extends DurableObject<Env> {
  readonly #lifecycle: ContainerLifecycle | null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const { container } = ctx
    if (!container) {
      this.#lifecycle = null
      return
    }
    this.#lifecycle = new ContainerLifecycle({
      container,
      storage: ctx.storage,
      spec: () => ({
        image: container.images.app ?? '',
        env: collectContainerEnv(env),
        instance: containerInstance(env),
      }),
      onExit: () => {
        if (shouldKeepContainerAwake(env)) ctx.waitUntil(ctx.storage.setAlarm(Date.now()))
      },
    })
    ctx.blockConcurrencyWhile(async () => {
      // This setting does not survive a restart of the object, unlike the container.
      if (container.running) await container.setInactivityTimeout(INACTIVITY_MS)
      await this.#scheduleCheck()
    })
  }

  override async fetch(request: Request): Promise<Response> {
    const lifecycle = this.#require()
    if (!this.#configured()) return unavailable('Service temporarily unavailable')
    const wasRunning = lifecycle.running
    try {
      const response = await lifecycle.fetch(request)
      if (!wasRunning) await this.ctx.container?.setInactivityTimeout(INACTIVITY_MS)
      return response
    } catch (error) {
      // Answered here, because the Worker repeats reads that end in an exception.
      if (!(error instanceof ContainerNotReadyError)) throw error
      console.error(`[container] ${error.message}`)
      return unavailable(RESTARTING)
    }
  }

  /** Watchdog. Runs every minute, and from the cron trigger in case the alarm was lost. */
  async check(): Promise<void> {
    const lifecycle = this.#require()
    if (isContainerFenced(this.env)) return lifecycle.stop()
    if (!shouldKeepContainerAwake(this.env)) return
    await this.#scheduleCheck()
    if (!this.#configured()) return
    await lifecycle.check()
    await this.ctx.container?.setInactivityTimeout(INACTIVITY_MS)
  }

  override async alarm(): Promise<void> {
    try {
      await this.check()
    } catch (error) {
      console.error('[container] Check failed:', error)
    }
    // Set last as well: an alarm that is running does not count as scheduled.
    await this.#scheduleCheck()
  }

  /** Used while rolling back: resolves once nothing runs here anymore. */
  async fence(): Promise<void> {
    await this.ctx.storage.deleteAlarm()
    await this.#require().stop()
  }

  async #scheduleCheck(): Promise<void> {
    if (!shouldKeepContainerAwake(this.env)) return
    if ((await this.ctx.storage.getAlarm()) !== null) return
    await this.ctx.storage.setAlarm(Date.now() + CHECK_INTERVAL_MS)
  }

  #configured(): boolean {
    const missing = missingSettings(this.env)
    if (missing.length > 0) console.error(`[container] Not started; missing ${missing.join(', ')}`)
    return missing.length === 0
  }

  #require(): ContainerLifecycle {
    if (!this.#lifecycle) throw new Error('No container is attached to this Durable Object')
    return this.#lifecycle
  }
}

function backend(env: Env): DurableObjectStub<DurabullContainer> {
  // Applies when the object is created for the first time; it never moves afterwards.
  const locationHint = env.DURABULL_CONTAINER_LOCATION as DurableObjectLocationHint | undefined
  return env.DURABULL_APP.getByName('primary', locationHint ? { locationHint } : undefined)
}

const RESTARTING = 'The service is restarting. Please retry in a few seconds.'

function unavailable(message: string): Response {
  return Response.json(
    { error: message },
    { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '2' } }
  )
}

async function forward(request: Request, env: Env): Promise<Response> {
  // Static files keep working while the backend is handed over to another platform.
  if (isContainerFenced(env)) {
    await backend(env).fence()
    return unavailable('Service temporarily unavailable')
  }
  const replayable = request.method === 'GET' || request.method === 'HEAD'
  for (let attempt = 1; ; attempt += 1) {
    try {
      // A stub is unusable after an error, so every attempt gets a new one.
      return await backend(env).fetch(replayable ? new Request(request) : request)
    } catch (error) {
      // Deploying restarts the Durable Object under requests that are in progress.
      if (replayable && attempt < 3) continue
      console.error('[worker] Backend unavailable:', error)
      return unavailable(RESTARTING)
    }
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const switched = surfaceSwitch(new URL(request.url))
    if (switched) return switched

    return createSiteHandler({
      files: workerFiles(env.ASSETS),
      backend: (forwarded) => forward(forwarded, env),
      surfaceOf: createSurfaceSelector(env.DURABULL_MARKETING_HOSTS),
    })(request)
  },

  async scheduled(_controller, env): Promise<void> {
    if (isContainerFenced(env)) await backend(env).fence()
    else await backend(env).check()
  },
} satisfies ExportedHandler<Env>
