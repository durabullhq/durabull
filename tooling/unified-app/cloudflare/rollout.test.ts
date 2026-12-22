import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { FakeContainer, type FakeOptions } from './fake-container'
import { chooseNearest, type Release, Rollout } from './rollout'
import { Slot } from './slot'

const SECRETS = {
  DATABASE_URL: 'postgres://db.example.com/app',
  BETTER_AUTH_SECRET: 'a',
  DURABULL_REDIS_URL_ENCRYPTION_KEY: 'b',
  DURABULL_SECRET_ENCRYPTION_KEY: 'c',
}
const V1: Release = { id: 'v1', timestamp: '2026-12-01T00:00:00Z' }
const V2: Release = { id: 'v2', timestamp: '2026-12-02T00:00:00Z' }
const V3: Release = { id: 'v3', timestamp: '2026-12-03T00:00:00Z' }

function fakeStorage() {
  const values = new Map<string, unknown>()
  const storage = {
    alarm: null as number | null,
    values,
    get: async (key: string) => structuredClone(values.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      const entries = typeof key === 'string' ? { [key]: value } : key
      for (const [name, entry] of Object.entries(entries)) values.set(name, structuredClone(entry))
    },
    getAlarm: async () => storage.alarm,
    setAlarm: async (at: number) => {
      storage.alarm = at
    },
    deleteAlarm: async () => {
      storage.alarm = null
    },
  }
  return storage
}

/** Both slots with fake containers, one coordinator, and Cloudflare's part in between. */
class World {
  deployed = V1
  env: Record<string, unknown> = { ...SECRETS, DURABULL_BACKGROUND_ENABLED: 'true' }
  /** Slots that still have old code, as busy objects do for a while. */
  readonly stale = new Map<string, Release>()
  readonly storage = fakeStorage()
  readonly containers: Record<string, FakeContainer> = {}
  readonly #storages: Record<string, ReturnType<typeof fakeStorage>> = {}
  readonly #slots = new Map<string, Promise<Slot>>()
  rollout = this.restartCoordinator()
  mostOwners = 0
  measurable = true

  constructor(options: Record<string, FakeOptions> = {}) {
    for (const name of ['a', 'b']) {
      const container = new FakeContainer(options[name])
      container.respond = async () => new Response(container.starts.at(-1)?.image)
      this.containers[name] = container
      this.#storages[name] = fakeStorage()
    }
  }

  restartCoordinator(): Rollout {
    this.rollout = new Rollout({
      storage: this.storage as never,
      slot: (name) => {
        const call =
          (method: 'describe' | 'prepare' | 'activate' | 'stop' | 'check' | 'retire') =>
          async (...args: string[]) =>
            ((await this.slot(name))[method] as (...args: string[]) => Promise<never>)(...args)
        return {
          describe: () => {
            // Only the idle slot is asked, and an idle object gets the deployed code.
            if (!this.stale.has(name)) this.reload(name)
            return call('describe')()
          },
          prepare: call('prepare'),
          activate: call('activate'),
          retire: call('retire'),
          stop: call('stop'),
          check: call('check'),
        }
      },
      chooseSlots: async () => ({ slots: ['a', 'b'], measured: this.measurable }),
      timings: {
        waitMs: 300,
        pollMs: 2,
        retryMs: 10,
        propagationMs: 5,
        reloadMs: 5,
        rollbackMs: 40,
      },
    })
    return this.rollout
  }

  slot(name: string): Promise<Slot> {
    let slot = this.#slots.get(name)
    if (!slot) {
      slot = this.#load(name)
      this.#slots.set(name, slot)
    }
    return slot
  }

  /** The object is restarted with the deployed code; its container keeps running. */
  reload(name: string) {
    this.#slots.delete(name)
  }

  #load(name: string): Promise<Slot> {
    const container = this.container(name)
    const release = this.stale.get(name) ?? this.deployed
    if (!this.stale.has(name)) container.images = { app: `app@${this.deployed.id}` }
    return Slot.load({
      container: container as unknown as Container,
      storage: this.#storages[name] as never,
      env: { ...this.env },
      release,
      peer: (peer) => ({ fetch: async (request) => (await this.slot(peer)).fetch(request) }),
      waitUntil: (work) => void work.catch(() => {}),
      timings: {
        startMs: 200,
        waitMs: 200,
        readyPollMs: 1,
        probeMs: 20,
        drainMs: 60,
        stopMs: 30,
        pauseMs: 1,
        maxPauseMs: 2,
      },
    })
  }

  container(name: string): FakeContainer {
    const container = this.containers[name]
    if (!container) throw new Error(`No container ${name}`)
    return container
  }

  /** Cloudflare gives new code to objects that are not in use. */
  deploy(release: Release, env: Record<string, unknown> = {}) {
    this.deployed = release
    this.env = { ...this.env, ...env }
    const serving = (this.storage.values.get('serving') as { slot: string } | null)?.slot
    for (const name of ['a', 'b']) if (name !== serving) this.reload(name)
  }

  /** Run alarms until there is nothing left to do. */
  async settle() {
    for (let round = 0; round < 40; round += 1) {
      const { alarm } = this.storage
      if (alarm === null) return
      await Bun.sleep(Math.max(0, alarm - Date.now()))
      this.storage.alarm = null
      await this.rollout.advance()
      this.#countOwners()
    }
    throw new Error('Did not settle')
  }

  #countOwners() {
    const owners = Object.values(this.containers).filter((c) => c.running && !c.status.held)
    this.mostOwners = Math.max(this.mostOwners, owners.length)
  }

  async release(release: Release, env?: Record<string, unknown>) {
    this.deploy(release, env)
    void this.rollout.route(release)
    await Bun.sleep(1)
    await this.settle()
  }

  /** What a visitor gets, through the Worker of the given release. */
  async ask(release = this.deployed): Promise<string> {
    const slot = await this.rollout.route(release)
    if (!slot) return 'unavailable'
    const response = await (await this.slot(slot)).fetch(new Request('https://app/api/x'))
    return response.ok ? response.text() : `error ${response.status}`
  }

  running(): string[] {
    return Object.entries(this.containers).flatMap(([name, c]) => (c.running ? [name] : []))
  }
}

const quiet: { mockRestore(): void }[] = []
beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    quiet.push(spyOn(console, level).mockImplementation(() => {}))
  }
})
afterEach(() => {
  for (const spy of quiet.splice(0)) spy.mockRestore()
})

describe('a good release', () => {
  test('the first one starts on demand, and requests wait for it', async () => {
    const world = new World()
    const first = world.ask()
    await Bun.sleep(5)
    await world.settle()
    expect(await first).toBe('app@v1')
    expect(await world.rollout.state(V1)).toBe('live')
    expect(world.container('a').log).toContain('activate')
  })

  test('the old one serves until the new one is healthy, then hands over', async () => {
    const world = new World({ b: { bootMs: 40 } })
    await world.release(V1)

    world.deploy(V2)
    expect(await world.ask()).toBe('app@v1')
    const rolling = world.settle()
    await Bun.sleep(15)
    expect(world.running()).toEqual(['a', 'b'])
    expect(await world.ask()).toBe('app@v1')
    expect(await world.rollout.state(V2)).toBe('rolling')

    await rolling
    expect(await world.ask()).toBe('app@v2')
    expect(await world.rollout.state(V2)).toBe('live')
    expect(world.running()).toEqual(['b'])
  })

  test('background jobs never have two owners', async () => {
    const world = new World()
    await world.release(V1)
    const [a, b] = [world.container('a'), world.container('b')]
    a.log = b.log = []
    await world.release(V2)
    // One shared log: the old container was told to stop before the new one got the jobs.
    expect(a.log.filter((entry) => !entry.startsWith('GET'))).toEqual([
      'start',
      'signal 15',
      'activate',
    ])
    expect(world.mostOwners).toBe(1)
  })

  test('slots alternate over many releases', async () => {
    const world = new World()
    for (const [index, release] of [V1, V2, V3].entries()) {
      await world.release(release)
      expect(await world.ask()).toBe(`app@${release.id}`)
      expect(world.running()).toEqual([index % 2 === 0 ? 'a' : 'b'])
    }
  })

  test('visitors with an outdated route are passed on', async () => {
    const world = new World()
    await world.release(V1)
    await world.release(V2)
    const retired = await world.slot('a')
    const response = await retired.fetch(
      new Request('https://app/api/x', { method: 'POST', body: '1' })
    )
    expect(await response.text()).toBe('app@v2')

    // Also while that slot is already preparing the release after it.
    world.container('a').hung = true
    world.deploy(V3)
    void world.rollout.route(V3)
    await Bun.sleep(1)
    const rolling = world.settle()
    await Bun.sleep(10)
    expect(await (await (await world.slot('a')).fetch(new Request('https://app/x'))).text()).toBe(
      'app@v2'
    )
    world.container('a').hung = false
    await rolling
    expect(await world.ask()).toBe('app@v3')
  })

  test('responses in progress are finished by the old release', async () => {
    const world = new World()
    await world.release(V1)
    const old = world.container('a')
    old.status.pending = 1
    setTimeout(() => {
      old.log.push('sent')
      old.status.pending = 0
    }, 30)
    await world.release(V2)
    expect(old.log.indexOf('sent')).toBeGreaterThan(0)
    expect(old.log.indexOf('sent')).toBeLessThan(old.log.indexOf('signal 15'))
  })

  test('waits until the demo has data, without depending on it', async () => {
    const world = new World()
    await world.release(V1)
    const next = world.container('b')
    next.status.demo = 'starting'
    world.deploy(V2)
    void world.rollout.route(V2)
    await Bun.sleep(1)
    const rolling = world.settle()
    await Bun.sleep(20)
    expect(await world.ask()).toBe('app@v1')
    next.status.demo = 'ready'
    await rolling
    expect(await world.ask()).toBe('app@v2')
  })
})

describe('a broken release', () => {
  test('one that crashes is discarded and the old one keeps serving', async () => {
    const world = new World({ b: { crashes: 1_000 } })
    await world.release(V1)
    await world.release(V2)
    expect(await world.rollout.state(V2)).toBe('failed')
    expect(await world.ask()).toBe('app@v1')
    expect(world.running()).toEqual(['a'])
    // It is not tried over and over again.
    expect(world.storage.alarm).toBeNull()
    expect(world.container('a').log).not.toContain('signal 15')
  })

  test.each([
    ['hangs', (container: FakeContainer) => void (container.hung = true)],
    [
      'answers its health check with an error',
      (container: FakeContainer) =>
        void (container.respond = async () => new Response('no', { status: 500 })),
    ],
  ])('one that %s is discarded as well', async (_, breakIt) => {
    const world = new World()
    await world.release(V1)
    breakIt(world.container('b'))
    await world.release(V2)
    expect(await world.rollout.state(V2)).toBe('failed')
    expect(await world.ask()).toBe('app@v1')
    expect(world.running()).toEqual(['a'])
  })

  test('one without its settings is not even started', async () => {
    const world = new World()
    await world.release(V1)
    await world.release(V2, { DATABASE_URL: '' })
    expect(await world.rollout.state(V2)).toBe('failed')
    expect(world.container('b').starts).toHaveLength(0)
    expect(await world.ask()).toBe('app@v1')
  })

  test('the very first one without settings is answered at once, not after a long wait', async () => {
    const world = new World()
    world.measurable = false
    await world.release(V1, { DATABASE_URL: '' })
    expect(await world.rollout.state(V1)).toBe('failed')
    const asked = Date.now()
    expect(await world.ask()).toBe('unavailable')
    expect(Date.now() - asked).toBeLessThan(50)
    // Nothing could be measured without an address, so the choice of slots is still open.
    expect(world.storage.values.has('slots')).toBe(false)

    world.measurable = true
    await world.release(V2, { DATABASE_URL: SECRETS.DATABASE_URL })
    expect(await world.ask()).toBe('app@v2')
    expect(world.storage.values.get('slots')).toEqual(['a', 'b'])
  })

  test('the first one recovers on its own once its database is back', async () => {
    const world = new World({ a: { crashes: 1_000 } })
    await world.release(V1)
    expect(await world.ask()).toBe('unavailable')
    world.container('a').crashes = 0
    await Bun.sleep(1)
    await world.settle()
    expect(await world.ask()).toBe('app@v1')
  })

  test('the next release is tried again', async () => {
    const world = new World({ b: { crashes: 1_000 } })
    await world.release(V1)
    await world.release(V2)
    expect(await world.ask()).toBe('app@v1')
    world.container('b').crashes = 0
    await world.release(V3)
    expect(await world.ask()).toBe('app@v3')
  })

  test('the old release survives a restart of its object, and even a crash', async () => {
    const world = new World({ b: { crashes: 1_000 } })
    await world.release(V1)
    await world.release(V2)
    // After five minutes Cloudflare gives the new code to busy objects, too.
    world.reload('a')
    expect(await world.ask()).toBe('app@v1')
    expect(world.container('a').starts).toHaveLength(1)

    world.container('a').exit(137)
    await Bun.sleep(5)
    expect(await world.ask()).toBe('app@v1')
    expect(world.container('a').starts).toHaveLength(2)
    expect(world.container('a').status.held).toBe(false)
  })
})

describe('interruptions', () => {
  test('waits for a slot that still has old code', async () => {
    const world = new World()
    await world.release(V1)
    world.stale.set('b', V1)
    world.deploy(V2)
    setTimeout(() => {
      world.stale.clear()
      world.reload('b')
    }, 20)
    void world.rollout.route(V2)
    await Bun.sleep(1)
    await world.settle()
    expect(await world.ask()).toBe('app@v2')
  })

  test('finishes handing over after the old slot could not be reached', async () => {
    const world = new World()
    await world.release(V1)
    const old = await world.slot('a')
    const retire = spyOn(old, 'retire').mockRejectedValueOnce(new Error('Network connection lost'))
    world.deploy(V2)
    void world.rollout.route(V2)
    await Bun.sleep(1)
    await world.settle()
    expect(retire).toHaveBeenCalledTimes(2)
    expect(await world.rollout.state(V2)).toBe('live')
    expect(world.running()).toEqual(['b'])
    expect(world.mostOwners).toBe(1)
  })

  test('continues where a restarted coordinator left off', async () => {
    const world = new World()
    await world.release(V1)
    await world.release(V2)
    // As if it had been restarted right after switching over.
    await world.storage.put({
      serving: { slot: 'b', release: 'v2', settled: false, previous: 'a' },
    })
    world.restartCoordinator()
    await world.rollout.check(V2)
    await world.settle()
    expect(await world.rollout.state(V2)).toBe('live')
  })

  test('a release that arrives during another one follows right after it', async () => {
    const world = new World({ b: { bootMs: 20 } })
    await world.release(V1)
    world.deploy(V2)
    void world.rollout.route(V2)
    await Bun.sleep(1)
    const rolling = world.settle()
    await Bun.sleep(5)
    world.deployed = V3
    void world.rollout.route(V3)
    await rolling
    await world.settle()
    expect(await world.ask()).toBe('app@v3')
    expect(world.running()).toHaveLength(1)
  })
})

describe('older releases', () => {
  test('stragglers do not undo a deployment', async () => {
    const world = new World()
    await world.release(V1)
    await world.release(V2)
    for (let i = 0; i < 6; i += 1) {
      expect(await world.ask(V1)).toBe('app@v2')
      expect(await world.ask(V2)).toBe('app@v2')
      await Bun.sleep(10)
    }
    expect(world.storage.alarm).toBeNull()
  })

  test('going back to one counts once nobody asks for the newer one anymore', async () => {
    const world = new World()
    await world.release(V1)
    await world.release(V2)
    world.deploy(V1)
    expect(await world.ask(V1)).toBe('app@v2')
    await Bun.sleep(45)
    await world.rollout.check(V1)
    await world.settle()
    expect(await world.ask(V1)).toBe('app@v1')
    expect(world.running()).toHaveLength(1)
  })
})

describe('fencing', () => {
  test('stops everything, also for stragglers, until a later release', async () => {
    const world = new World()
    await world.release(V1)
    world.deploy(V2, { DURABULL_CONTAINER_FENCED: 'true' })
    await world.rollout.fence(V2)
    expect(world.running()).toEqual([])

    void world.rollout.route(V1)
    await Bun.sleep(5)
    expect(world.storage.alarm).toBeNull()
    expect(world.running()).toEqual([])

    // An outdated route ends in an error, after which the Worker asks for the current one.
    const closed = (await world.slot('a')).fetch(new Request('https://app/x'))
    await expect(closed).rejects.toThrow('closed')

    await world.release(V3, { DURABULL_CONTAINER_FENCED: undefined })
    expect(await world.ask()).toBe('app@v3')
  })

  test('wins over a release that is just starting', async () => {
    const world = new World({ b: { bootMs: 30 } })
    await world.release(V1)
    world.deploy(V2)
    void world.rollout.route(V2)
    await Bun.sleep(1)
    const rolling = world.settle()
    await Bun.sleep(10)
    await world.rollout.fence(V3)
    await rolling
    expect(world.running()).toEqual([])
  })
})

describe('standby', () => {
  test('sleeps when unused and wakes up for a request', async () => {
    const world = new World()
    await world.release(V1, { DURABULL_BACKGROUND_ENABLED: 'false' })
    world.container('a').exit(0)
    await Bun.sleep(2)
    await world.rollout.check(V1)
    expect(world.running()).toEqual([])
    expect(await world.ask()).toBe('app@v1')
  })
})

test('the slots closest to the database are chosen', async () => {
  const latency: Record<string, number | null> = { far: 60, broken: null, near: 8, close: 12 }
  const measure = async (name: string) => {
    if (name === 'down') throw new Error('unreachable')
    return latency[name] ?? null
  }
  expect(await chooseNearest(['far', 'down', 'near', 'broken', 'close'], measure)).toEqual({
    slots: ['near', 'close'],
    measured: true,
  })
  expect(await chooseNearest(['broken', 'down'], measure)).toEqual({
    slots: ['broken', 'down'],
    measured: false,
  })
})
