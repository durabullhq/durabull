import { describe, expect, test } from 'bun:test'
import {
  ContainerLifecycle,
  ContainerNotReadyError,
  type ContainerSpec,
  ContainerUnavailableError,
  type LifecycleStorage,
} from './lifecycle'

interface FakeOptions {
  /** Starts that exit immediately before one succeeds. */
  crashes?: number
  bootMs?: number
  ignoresSigterm?: boolean
}

/** Behaves like `ctx.container`, including its refusal to run two at once. */
class FakeContainer {
  running = false
  images = { app: 'app@sha256:1' }
  log: string[] = []
  starts: ContainerStartupOptions[] = []
  hung = false
  respond: (request: Request) => Promise<Response> = async () => new Response('ok')
  #bootedAt = 0
  #exit: PromiseWithResolvers<void> | null = null
  #crashes: number

  constructor(readonly options: FakeOptions = {}) {
    this.#crashes = options.crashes ?? 0
  }

  start(options: ContainerStartupOptions) {
    if (this.running) throw new Error('already running')
    this.log.push('start')
    this.starts.push(options)
    this.running = true
    this.#exit = Promise.withResolvers()
    this.#exit.promise.catch(() => {})
    this.#bootedAt = Date.now() + (this.options.bootMs ?? 5)
    if (this.#crashes > 0) {
      this.#crashes -= 1
      queueMicrotask(() => this.exit(1))
    }
  }
  monitor() {
    return this.#exit?.promise ?? Promise.resolve()
  }
  exit(code: number) {
    this.running = false
    if (code === 0) this.#exit?.resolve()
    else this.#exit?.reject(Object.assign(new Error(`exit ${code}`), { exitCode: code }))
  }
  signal(signal: number) {
    this.log.push(`signal ${signal}`)
    if (!this.options.ignoresSigterm) setTimeout(() => this.exit(0), 5)
  }
  async destroy() {
    this.log.push('destroy')
    this.exit(0)
  }
  async setInactivityTimeout() {}
  getTcpPort() {
    return {
      fetch: async (input: string | Request) => {
        const request = new Request(input)
        if (!this.running || Date.now() < this.#bootedAt) throw new Error('not listening')
        if (this.hung) return new Promise<Response>(() => {})
        if (new URL(request.url).pathname === '/__container/ready') return new Response('ready')
        this.log.push(`${request.method} ${request.url}`)
        return this.respond(request)
      },
    }
  }
}

const TIMINGS = {
  startMs: 2_000,
  waitMs: 3_000,
  readyPollMs: 2,
  probeMs: 20,
  drainMs: 50,
  stopMs: 40,
  pauseMs: 60,
  maxPauseMs: 100,
}

function fakeStorage() {
  const values = new Map<string, unknown>()
  return {
    values,
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => void values.set(key, value),
    sync: async () => {},
  } as unknown as LifecycleStorage & { values: Map<string, unknown> }
}

function setup(options?: FakeOptions, spec: Partial<ContainerSpec> = {}) {
  const container = new FakeContainer(options)
  const storage = fakeStorage()
  const current: ContainerSpec = {
    image: 'app@sha256:1',
    env: { A: '1', B: '2' },
    instance: { vcpu: 0.5, memoryMib: 512, diskMb: 2000 },
    ...spec,
  }
  const exits: string[] = []
  let generation = 0
  /** What a deployment or eviction does: a new instance takes over, the old one is gone. */
  const attach = () => {
    generation += 1
    const own = generation
    return new ContainerLifecycle({
      container: container as unknown as Container,
      storage,
      spec: () => current,
      onExit: (reason) => {
        if (own === generation) exits.push(reason)
      },
      timings: TIMINGS,
    })
  }
  return { container, storage, spec: current, exits, attach, lifecycle: attach() }
}

const request = (path = '/api/x', init?: RequestInit) =>
  new Request(`https://app.durabull.io${path}`, init)

describe('starting', () => {
  test('concurrent first requests share one start and wait until it is ready', async () => {
    const { container, storage, lifecycle } = setup({ bootMs: 30 })
    const responses = await Promise.all([1, 2, 3].map(() => lifecycle.fetch(request())))
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200])
    expect(container.starts).toHaveLength(1)
    expect(container.starts[0]).toMatchObject({
      image: 'app@sha256:1',
      enableInternet: true,
      env: { A: '1', B: '2' },
      instance: { vcpu: 0.5, memoryMib: 512, diskMb: 2000 },
    })
    // Only a digest is remembered: the environment contains secrets.
    expect([...storage.values.values()]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)])
    expect(container.log).toContain('GET http://app.durabull.io/api/x')
  })

  test('retries a container that crashes while starting', async () => {
    const { container, lifecycle } = setup({ crashes: 1 })
    expect((await lifecycle.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(2)
  })

  test('a request does not wait forever, while starting continues', async () => {
    const { container } = setup({ bootMs: 60 })
    const slow = new ContainerLifecycle({
      container: container as unknown as Container,
      storage: fakeStorage(),
      spec: () => ({ image: 'a', env: {}, instance: { vcpu: 1, memoryMib: 256, diskMb: 2000 } }),
      timings: { ...TIMINGS, waitMs: 20 },
    })
    await expect(slow.fetch(request())).rejects.toBeInstanceOf(ContainerNotReadyError)
    await slow.ensureReady()
    expect((await slow.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(1)
  })

  test('gives up after the deadline and can recover later', async () => {
    const { container, lifecycle } = setup({ crashes: 3 })
    const impatient = new ContainerLifecycle({
      container: container as unknown as Container,
      storage: fakeStorage(),
      spec: () => ({ image: 'a', env: {}, instance: { vcpu: 1, memoryMib: 256, diskMb: 2000 } }),
      timings: { ...TIMINGS, startMs: 100 },
    })
    await expect(impatient.fetch(request())).rejects.toBeInstanceOf(ContainerUnavailableError)
    expect((await lifecycle.fetch(request())).status).toBe(200)
  })

  test('replaces a container that runs but never becomes ready', async () => {
    const { container } = setup()
    const own = new ContainerLifecycle({
      container: container as unknown as Container,
      storage: fakeStorage(),
      spec: () => ({ image: 'a', env: {}, instance: { vcpu: 1, memoryMib: 256, diskMb: 2000 } }),
      timings: { ...TIMINGS, startMs: 30 },
    })
    container.hung = true
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect(container.starts).toHaveLength(attempt === 1 ? 0 : 1)
      await expect(own.ensureReady()).rejects.toBeInstanceOf(ContainerNotReadyError)
    }
    expect(container.running).toBe(false)
    container.hung = false
    expect((await own.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(2)
  })

  test('pauses when the container keeps exiting, then recovers on its own', async () => {
    const { container, lifecycle } = setup({ crashes: 3 })
    await expect(lifecycle.fetch(request())).rejects.toBeInstanceOf(ContainerNotReadyError)
    expect(container.starts).toHaveLength(3)

    // During the pause requests are answered at once and start nothing.
    const asked = Date.now()
    await expect(lifecycle.fetch(request())).rejects.toBeInstanceOf(ContainerNotReadyError)
    expect(Date.now() - asked).toBeLessThan(30)
    expect(container.starts).toHaveLength(3)

    await Bun.sleep(TIMINGS.pauseMs)
    expect((await lifecycle.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(4)
  })
})

describe('deploying', () => {
  test('adopts a container that already runs the current configuration', async () => {
    const { container, lifecycle, attach } = setup()
    await lifecycle.ensureReady()
    await attach().fetch(request())
    expect(container.starts).toHaveLength(1)
  })

  test.each([
    ['image', { image: 'app@sha256:2' }],
    ['environment', { env: { A: '1', B: 'rotated' } }],
    ['size', { instance: { vcpu: 0.5, memoryMib: 1024, diskMb: 2000 } }],
  ])('replaces the container when the %s changed, stopping the old one first', async (_, change) => {
    const { container, lifecycle, attach, spec, exits } = setup()
    await lifecycle.ensureReady()
    Object.assign(spec, change)
    expect((await attach().fetch(request())).status).toBe(200)
    expect(container.log.slice(0, 3)).toEqual(['start', 'signal 15', 'start'])
    expect(exits).toEqual([])
  })

  test('replaces a container it knows nothing about', async () => {
    const { container, storage, lifecycle, attach } = setup()
    await lifecycle.ensureReady()
    storage.values.clear()
    await attach().ensureReady()
    expect(container.starts).toHaveLength(2)
  })

  test('the order of variables does not matter', async () => {
    const { container, lifecycle, attach, spec } = setup()
    await lifecycle.ensureReady()
    spec.env = { B: '2', A: '1' }
    await attach().ensureReady()
    expect(container.starts).toHaveLength(1)
  })
})

describe('stopping', () => {
  test('lets requests in progress finish first', async () => {
    const { container, lifecycle } = setup()
    container.respond = async () => {
      await Bun.sleep(20)
      container.log.push('answered')
      return new Response('done')
    }
    const slow = lifecycle.fetch(request())
    await Bun.sleep(12)
    await lifecycle.stop()
    expect(await (await slow).text()).toBe('done')
    expect(container.log.indexOf('answered')).toBeLessThan(container.log.indexOf('signal 15'))
    expect(container.running).toBe(false)
  })

  test('removes a container that ignores SIGTERM', async () => {
    const { container, lifecycle } = setup({ ignoresSigterm: true })
    await lifecycle.ensureReady()
    await lifecycle.stop()
    expect(container.log).toEqual(['start', 'signal 15', 'destroy'])
  })

  test('does nothing when nothing runs', async () => {
    const { container, lifecycle } = setup()
    await lifecycle.stop()
    expect(container.log).toEqual([])
  })
})

describe('failures', () => {
  test('reports an unexpected exit, then serves the next request from a new container', async () => {
    const { container, lifecycle, exits } = setup()
    await lifecycle.ensureReady()
    container.exit(137)
    await Bun.sleep(5)
    expect(exits).toEqual(['exit 137'])
    expect((await lifecycle.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(2)
  })

  test('repeats reads but never writes when the connection drops', async () => {
    const { container, lifecycle } = setup()
    let failures = 1
    container.respond = async () => {
      if (failures-- > 0) throw new Error('connection reset')
      return new Response('second try')
    }
    expect(await (await lifecycle.fetch(request())).text()).toBe('second try')

    failures = 1
    const write = lifecycle.fetch(request('/api/jobs', { method: 'POST', body: '{}' }))
    await expect(write).rejects.toBeInstanceOf(ContainerUnavailableError)
    // The Worker may repeat a dropped read, but not a start that failed.
    await expect(write).rejects.not.toBeInstanceOf(ContainerNotReadyError)
    expect(container.log.filter((entry) => entry.startsWith('POST'))).toHaveLength(1)
  })

  test('restarts a container only after it stayed unresponsive', async () => {
    const { container, lifecycle } = setup()
    await lifecycle.check()
    container.hung = true
    await lifecycle.check()
    await lifecycle.check()
    expect(container.starts).toHaveLength(1)
    const recovery = lifecycle.check()
    await Bun.sleep(TIMINGS.probeMs + 5)
    container.hung = false
    await recovery
    expect(container.starts).toHaveLength(2)
  })

  test('passes redirects through instead of following them', async () => {
    const { container, lifecycle } = setup()
    container.respond = async (received) => {
      expect(received.redirect).toBe('manual')
      return new Response(null, { status: 302, headers: { Location: 'https://example.com/' } })
    }
    expect((await lifecycle.fetch(request('/api/auth/callback'))).status).toBe(302)
  })
})
