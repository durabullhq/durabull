import { connect } from 'cloudflare:sockets'
import { DurableObject } from 'cloudflare:workers'
import { createSiteHandler } from '../../../apps/web/server/site'
import { workerFiles } from './assets'
import { isContainerFenced } from './env-allowlist'
import { chooseNearest, type Release, Rollout, type RolloutState } from './rollout'
import { RESTARTING, Slot, unavailable } from './slot'
import { createSurfaceSelector, surfaceSwitch } from './surface'

export interface Env {
  ASSETS: Fetcher
  DURABULL_APP: DurableObjectNamespace<DurabullContainer>
  DURABULL_ROLLOUT: DurableObjectNamespace<DurabullRollout>
  DURABULL_SIGNPOST: DurableObjectNamespace<DurabullSignpost>
  RELEASE: WorkerVersionMetadata
  DURABULL_MARKETING_HOSTS?: string
  DURABULL_CONTAINER_LOCATION?: string
  [key: string]: unknown
}

/** More candidates make it likelier that two are close to the database. Unused ones cost nothing. */
const SLOT_CANDIDATES = Array.from({ length: 16 }, (_, index) => `slot-${index + 1}`)

function release(env: Env): Release {
  return { id: env.RELEASE.id, timestamp: env.RELEASE.timestamp }
}

/**
 * Best effort, and only when an object is created for the first time: changing the hint later does
 * not move it. Its container is not guaranteed to run in the same place either.
 */
function near(env: Env): DurableObjectNamespaceGetDurableObjectOptions | undefined {
  const locationHint = env.DURABULL_CONTAINER_LOCATION as DurableObjectLocationHint | undefined
  return locationHint ? { locationHint } : undefined
}

const slotStub = (env: Env, name: string) => env.DURABULL_APP.getByName(name, near(env))
const rolloutStub = (env: Env) => env.DURABULL_ROLLOUT.getByName('main', near(env))

/** Owns one container that runs the API and, if it is the active one, all background jobs. */
export class DurabullContainer extends DurableObject<Env> {
  #slot: Slot | null = null

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const { container } = ctx
    if (!container) return
    ctx.blockConcurrencyWhile(async () => {
      this.#slot = await Slot.load({
        container,
        storage: ctx.storage,
        env,
        release: release(env),
        peer: (name) => slotStub(env, name),
        waitUntil: (work) => ctx.waitUntil(work),
      })
    })
  }

  override fetch(request: Request): Promise<Response> {
    return this.#require().fetch(request)
  }

  override alarm(): Promise<void> {
    return this.#require().alarm()
  }

  describe() {
    return this.#require().describe()
  }
  prepare() {
    return this.#require().prepare()
  }
  activate() {
    return this.#require().activate()
  }
  retire(successor: string) {
    return this.#require().retire(successor)
  }
  stop() {
    return this.#require().stop()
  }
  check() {
    return this.#require().check()
  }

  /** Milliseconds to open a connection to the database. Nothing is sent, not even a login. */
  async databaseLatency(): Promise<number | null> {
    if (typeof this.env.DATABASE_URL !== 'string') return null
    const { hostname, port } = new URL(this.env.DATABASE_URL)
    let best: number | null = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const started = Date.now()
      const socket = connect({ hostname, port: Number(port || 5432) })
      await socket.opened
      best = Math.min(best ?? Number.POSITIVE_INFINITY, Date.now() - started)
      await socket.close()
    }
    return best
  }

  #require(): Slot {
    if (!this.#slot) throw new Error('No container is attached to this Durable Object')
    return this.#slot
  }
}

/** Decides which container serves. There is a single instance of this object. */
export class DurabullRollout extends DurableObject<Env> {
  readonly #rollout: Rollout

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#rollout = new Rollout({
      storage: {
        get: (key) => ctx.storage.get(key),
        put: (entries) => ctx.storage.put(entries),
        getAlarm: () => ctx.storage.getAlarm(),
        setAlarm: (at) => ctx.storage.setAlarm(at),
        deleteAlarm: () => ctx.storage.deleteAlarm(),
      },
      slot: (name) => slotStub(env, name),
      chooseSlots: () =>
        chooseNearest(SLOT_CANDIDATES, (name) => slotStub(env, name).databaseLatency()),
    })
  }

  route(asking: Release): Promise<string | null> {
    return this.#rollout.route(asking)
  }
  state(asking: Release): Promise<RolloutState> {
    return this.#rollout.state(asking)
  }
  check(asking: Release): Promise<void> {
    return this.#rollout.check(asking)
  }
  fence(asking: Release): Promise<void> {
    return this.#rollout.fence(asking)
  }
  override alarm(): Promise<void> {
    return this.#rollout.advance()
  }
}

const ROUTE_TTL_MS = 10_000

/**
 * Remembers which slot serves, close to the visitors. The rollout is a single object that may be
 * far away from them, while there is one signpost per Cloudflare location: created without a
 * hint, an object is placed near whoever asks for it first.
 *
 * An outdated answer does no harm, because a slot that no longer serves passes requests on.
 */
export class DurabullSignpost extends DurableObject<Env> {
  #refreshAt = 0
  #askedBy = ''

  async route(asking: Release): Promise<string | null> {
    const known = await this.ctx.storage.get<string>('slot')
    if (!known) return this.#refresh(asking)
    // A release that has not asked before may be one the rollout does not know yet.
    if (Date.now() >= this.#refreshAt || this.#askedBy !== asking.id) {
      this.#refreshAt = Date.now() + ROUTE_TTL_MS
      this.#askedBy = asking.id
      this.ctx.waitUntil(
        this.#refresh(asking).catch((error) => console.warn('[signpost] No new route:', error))
      )
    }
    return known
  }

  async #refresh(asking: Release): Promise<string | null> {
    const slot = await rolloutStub(this.env).route(asking)
    if (slot) await this.ctx.storage.put('slot', slot)
    else await this.ctx.storage.delete('slot')
    return slot
  }
}

/** Kept for as long as Cloudflare reuses this Worker, which with little traffic is not long. */
let route: { slot: string; refreshAt: number } | null = null

async function currentSlot(request: Request, env: Env): Promise<string | null> {
  if (route && Date.now() < route.refreshAt) return route.slot
  const colo = typeof request.cf?.colo === 'string' ? request.cf.colo : 'unknown'
  const slot = await env.DURABULL_SIGNPOST.getByName(colo).route(release(env))
  route = slot ? { slot, refreshAt: Date.now() + ROUTE_TTL_MS } : null
  return slot
}

async function forward(request: Request, env: Env): Promise<Response> {
  // Static files keep working while the backend is handed over to another platform.
  if (isContainerFenced(env)) {
    await rolloutStub(env).fence(release(env))
    return unavailable('Service temporarily unavailable')
  }
  const replayable = request.method === 'GET' || request.method === 'HEAD'
  for (let attempt = 1; ; attempt += 1) {
    try {
      // After a failure only the rollout itself can tell for sure.
      const slot =
        attempt === 1
          ? await currentSlot(request, env)
          : await rolloutStub(env).route(release(env))
      if (!slot) return unavailable('Service temporarily unavailable')
      // A stub is unusable after an error, so every attempt gets a new one.
      return await slotStub(env, slot).fetch(replayable ? new Request(request) : request)
    } catch (error) {
      route = null
      if (replayable && attempt < 3) continue
      console.error('[worker] Backend unavailable:', error)
      return unavailable(RESTARTING)
    }
  }
}

/**
 * Lets the deploy script wait for its release. Only answers for the release this Worker
 * belongs to, whose random id nobody else knows.
 */
async function rolloutStatus(id: string, env: Env): Promise<Response> {
  const headers = { 'Cache-Control': 'no-store' }
  if (id !== env.RELEASE.id) return new Response(null, { status: 404, headers })
  if (isContainerFenced(env)) {
    await rolloutStub(env).fence(release(env))
    return Response.json({ state: 'fenced' }, { headers })
  }
  return Response.json({ state: await rolloutStub(env).state(release(env)) }, { headers })
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)
    const asked = /^\/__rollout\/([\w-]+)$/.exec(url.pathname)?.[1]
    if (asked) return rolloutStatus(asked, env)

    const switched = surfaceSwitch(url)
    if (switched) return switched

    return createSiteHandler({
      files: workerFiles(env.ASSETS),
      backend: (forwarded) => forward(forwarded, env),
      surfaceOf: createSurfaceSelector(env.DURABULL_MARKETING_HOSTS),
    })(request)
  },

  async scheduled(_controller, env): Promise<void> {
    if (isContainerFenced(env)) await rolloutStub(env).fence(release(env))
    else await rolloutStub(env).check(release(env))
  },
} satisfies ExportedHandler<Env>
