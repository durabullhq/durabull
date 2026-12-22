import { describe, expect, test } from 'bun:test'
import { FakeContainer, type FakeOptions } from './fake-container'
import {
  ContainerLifecycle,
  ContainerNotReadyError,
  type ContainerSpec,
  ContainerUnavailableError,
} from './lifecycle'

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

const SPEC: ContainerSpec = {
  image: 'app@sha256:1',
  env: { A: '1', B: '2' },
  instance: { vcpu: 0.5, memoryMib: 512, diskMb: 2000 },
}

function setup(options?: FakeOptions, timings: Partial<typeof TIMINGS> = {}) {
  const container = new FakeContainer(options)
  const exits: string[] = []
  const asked: number[] = []
  let generation = 0
  /** What an eviction does: a new instance takes over, the old one is gone. */
  const attach = (wanted = true) => {
    generation += 1
    const own = generation
    return new ContainerLifecycle({
      container: container as unknown as Container,
      wanted,
      spec: (failedStarts) => {
        asked.push(failedStarts)
        return SPEC
      },
      onExit: (reason) => {
        if (own === generation) exits.push(reason)
      },
      timings: { ...TIMINGS, ...timings },
    })
  }
  return { container, exits, asked, attach, lifecycle: attach() }
}

const request = (path = '/api/x', init?: RequestInit) =>
  new Request(`https://app.durabull.io${path}`, init)

describe('starting', () => {
  test('concurrent first requests share one start and wait until it is ready', async () => {
    const { container, lifecycle } = setup({ bootMs: 30 })
    const responses = await Promise.all([1, 2, 3].map(() => lifecycle.fetch(request())))
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200])
    expect(container.starts).toHaveLength(1)
    expect(container.starts[0]).toMatchObject({
      image: 'app@sha256:1',
      enableInternet: true,
      env: { A: '1', B: '2' },
      instance: { vcpu: 0.5, memoryMib: 512, diskMb: 2000 },
    })
    expect(container.log).toContain('GET http://app.durabull.io/api/x')
  })

  test('retries a container that crashes while starting', async () => {
    const { container, asked, lifecycle } = setup({ crashes: 1 })
    expect((await lifecycle.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(2)
    expect(asked).toEqual([0, 1])
  })

  test('a request does not wait forever, while starting continues', async () => {
    const { container, lifecycle } = setup({ bootMs: 60 }, { waitMs: 20 })
    await expect(lifecycle.fetch(request())).rejects.toBeInstanceOf(ContainerNotReadyError)
    await lifecycle.ensureReady()
    expect((await lifecycle.fetch(request())).status).toBe(200)
    expect(container.starts).toHaveLength(1)
  })

  test('removes a container that never becomes ready and can recover later', async () => {
    const { container, lifecycle } = setup({}, { startMs: 30 })
    container.hung = true
    await expect(lifecycle.ensureReady()).rejects.toBeInstanceOf(ContainerNotReadyError)
    expect(container.running).toBe(false)
    container.hung = false
    expect((await lifecycle.fetch(request())).status).toBe(200)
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

describe('restarts of the Durable Object', () => {
  test('keeps the container that is already running', async () => {
    const { container, lifecycle, attach } = setup()
    await lifecycle.ensureReady()
    await attach().fetch(request())
    expect(container.starts).toHaveLength(1)
  })

  test('starts nothing where nothing is meant to run', async () => {
    const { container, attach } = setup()
    await expect(attach(false).fetch(request())).rejects.toBeInstanceOf(ContainerNotReadyError)
    expect(container.starts).toHaveLength(0)
  })

  test('start always begins from scratch', async () => {
    const { container, lifecycle, attach } = setup()
    await lifecycle.ensureReady()
    await attach(false).start()
    expect(container.log).toEqual(['start', 'signal 15', 'start'])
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

  test('waits for responses that only the container knows about, but not forever', async () => {
    const { container, lifecycle } = setup()
    await lifecycle.ensureReady()
    container.status.pending = 1
    setTimeout(() => {
      container.log.push('sent')
      container.status.pending = 0
    }, 20)
    await lifecycle.stop()
    expect(container.log).toEqual(['start', 'sent', 'signal 15'])

    await lifecycle.start()
    container.status.pending = 1
    const asked = Date.now()
    await lifecycle.stop()
    expect(Date.now() - asked).toBeWithin(TIMINGS.drainMs - 2, TIMINGS.drainMs + 100)
    expect(container.running).toBe(false)
  })

  test('is final: requests that were waiting do not start it again', async () => {
    const { container, lifecycle } = setup({ bootMs: 1_000 })
    const waiting = lifecycle.fetch(request())
    waiting.catch(() => {})
    await Bun.sleep(10)
    await lifecycle.stop()
    await expect(waiting).rejects.toBeInstanceOf(ContainerUnavailableError)
    expect(container.running).toBe(false)
    expect(container.starts).toHaveLength(1)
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
