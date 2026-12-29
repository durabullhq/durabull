import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
  setSystemTime,
  spyOn,
} from 'bun:test'
import { EventEmitter } from 'node:events'
import { env } from '@durabull/env'
import type ConnectorConstructor from 'ioredis/built/connectors/ConnectorConstructor'

interface MockRedisClient {
  url: string
  status: string
  quits: number
  disconnects: number
  emit(event: string, error?: Error): void
  listenerCount(event: string): number
  endConnection(): void
}

const queueInstances: Array<{
  name: string
  opts: { prefix?: string; connection?: MockRedisClient }
  closed: boolean
  schedulerClosed: boolean
}> = []
const scanCalls: Array<Array<string | number>> = []
const redisInstances: MockRedisClient[] = []
let connectErrors: string[] = []
// When set, connect() stays pending until the client is disconnected.
let connectHangs = false
// When set, BullMQ fails to start on the shared client (it rejects queue.client).
let queueStartError: string | null = null
// What EXISTS and HGETALL answer.
let existsReply: number | Error = 1
let metaReply: Record<string, string> = {}
const metaReads: string[] = []
let importId = 0

async function importFreshRedis(): Promise<typeof import('./redis')> {
  importId += 1
  return import(`./redis?redis-prefix-test=${importId}`) as Promise<typeof import('./redis')>
}

mock.module('bullmq', () => ({
  Queue: class MockQueue {
    closed = false
    schedulerClosed = false
    readonly client: Promise<unknown>
    readonly _jobScheduler = {
      close: async () => {
        this.schedulerClosed = true
      },
    }

    constructor(
      readonly name: string,
      readonly opts: { prefix?: string; connection?: MockRedisClient }
    ) {
      this.client = queueStartError
        ? Promise.reject(new Error(queueStartError))
        : Promise.resolve(opts.connection)
      queueInstances.push(this)
    }

    on() {}

    async close() {
      this.closed = true
    }
  },
}))

/** Lets promise callbacks such as queue.client's run. */
async function flushPromises() {
  await Bun.sleep(0)
}

mock.module('ioredis', () => ({
  Redis: class MockRedis extends EventEmitter {
    status = 'wait'
    quits = 0
    disconnects = 0

    constructor(
      readonly url: string,
      readonly options: unknown
    ) {
      super()
      redisInstances.push(this)
    }

    async connect() {
      if (connectHangs) {
        await new Promise((resolve) => this.once('end', resolve))
        throw new Error('Connection is closed.')
      }
      if (connectErrors.length === 0) {
        this.status = 'ready'
        this.emit('ready')
        return
      }
      // Mirrors ioredis: the cause arrives as error events, connect() rejects generically.
      for (const message of connectErrors) this.emit('error', new Error(message))
      throw new Error('Connection is closed.')
    }

    async quit() {
      this.quits += 1
      this.endConnection()
    }

    disconnect() {
      this.disconnects += 1
      this.endConnection()
    }

    // Mirrors ioredis giving up after its reconnect attempts, or finishing a close.
    endConnection() {
      if (this.status === 'end') return
      this.status = 'end'
      this.emit('end')
    }

    async exists() {
      if (existsReply instanceof Error) throw existsReply
      return existsReply
    }

    async hgetall(key: string) {
      metaReads.push(key)
      return metaReply
    }

    async scan(...args: Array<string | number>): Promise<[string, string[]]> {
      scanCalls.push(args)
      return ['0', []]
    }
  },
}))

describe('redis queue prefix handling', () => {
  beforeEach(() => {
    queueInstances.length = 0
    redisInstances.length = 0
    scanCalls.length = 0
  })

  it('caches queues separately by connection URL and prefix', async () => {
    const { getQueue } = await importFreshRedis()

    const first = await getQueue('conn-1', 'redis://localhost:6379/0', 'email', 'bull')
    const same = await getQueue('conn-1', 'redis://localhost:6379/0', 'email', 'bull')
    const differentPrefix = await getQueue(
      'conn-1',
      'redis://localhost:6379/0',
      'email',
      'tenant-a'
    )
    const differentUrl = await getQueue('conn-1', 'redis://localhost:6379/1', 'email', 'bull')

    expect(same).toBe(first)
    expect(differentPrefix).not.toBe(first)
    expect(differentUrl).not.toBe(first)
    expect(queueInstances.map((queue) => queue.opts.prefix)).toContain('tenant-a')
    expect(queueInstances.map((queue) => queue.opts.connection?.url)).toContain(
      'redis://localhost:6379/1'
    )
  })

  it('escapes prefix glob characters when scanning queue metadata', async () => {
    const { debugGetBullKeys, scanQueuesPage } = await importFreshRedis()

    await scanQueuesPage('conn-2', 'redis://localhost:6379/0', '0', 100, 'bull\\prod[1]*?')
    await debugGetBullKeys('conn-3', 'redis://localhost:6379/0', 'bull\\prod[1]*?')

    expect(scanCalls[0]).toEqual(['0', 'MATCH', 'bull\\\\prod\\[1\\]\\*\\?:*:meta', 'COUNT', 100])
    expect(scanCalls[1]).toEqual(['0', 'MATCH', 'bull\\\\prod\\[1\\]\\*\\?:*', 'COUNT', 100])
  })
})

describe('redis connection failure backoff', () => {
  const resolvedHosts: string[] = []
  let unresolvableHosts = new Set<string>()
  let addresses = ['8.8.8.8']

  async function importWithResolver() {
    const redis = await importFreshRedis()
    redis.__redisTestUtils.setHostnameResolver(async (hostname) => {
      resolvedHosts.push(hostname)
      if (unresolvableHosts.has(hostname)) {
        throw new Error(`getaddrinfo ENOTFOUND ${hostname}`)
      }
      return addresses
    })
    return redis
  }

  beforeEach(() => {
    redisInstances.length = 0
    resolvedHosts.length = 0
    unresolvableHosts = new Set()
    addresses = ['8.8.8.8']
    connectErrors = []
    queueInstances.length = 0
    connectHangs = false
    queueStartError = null
    setSystemTime(new Date('2026-10-28T00:00:00Z'))
  })

  afterEach(() => {
    setSystemTime()
  })

  it('rejects unresolvable hosts without creating a client', async () => {
    const { getRedis } = await importWithResolver()
    unresolvableHosts.add('deleted-review-app.example.com')

    const attempt = getRedis(
      'conn-dns',
      'redis://default:secret@deleted-review-app.example.com:6379',
      'Review app',
      undefined,
      { cache: false }
    )

    await expect(attempt).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      message:
        'Failed to connect to Redis (Review app): getaddrinfo ENOTFOUND deleted-review-app.example.com',
    })
    expect(redisInstances).toHaveLength(0)
  })

  it('skips DNS resolution for IP literals', async () => {
    const { getRedis } = await importWithResolver()

    await getRedis('conn-ip4', 'redis://127.0.0.1:6379')
    await getRedis('conn-ip6', 'redis://[::1]:6379')

    expect(resolvedHosts).toEqual([])
    expect(redisInstances).toHaveLength(2)
  })

  it('backs off repeated connect failures exponentially up to five minutes', async () => {
    const { getRedis } = await importWithResolver()
    connectErrors = ['connect ETIMEDOUT']
    const url = 'redis://unreachable.example.com:6379'
    const start = Date.now()

    await expect(getRedis('conn-down', url)).rejects.toThrow('connect ETIMEDOUT')
    expect(redisInstances).toHaveLength(1)

    // Within the first 5s window no new client is created.
    setSystemTime(new Date(start + 4_999))
    await expect(getRedis('conn-down', url)).rejects.toThrow('connect ETIMEDOUT')
    expect(redisInstances).toHaveLength(1)

    let elapsed = 0
    const expectedWindows = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]
    for (const [index, windowMs] of expectedWindows.entries()) {
      elapsed += windowMs
      setSystemTime(new Date(start + elapsed - 1))
      await expect(getRedis('conn-down', url)).rejects.toThrow('connect ETIMEDOUT')
      expect(redisInstances).toHaveLength(index + 1)

      setSystemTime(new Date(start + elapsed))
      await expect(getRedis('conn-down', url)).rejects.toThrow('connect ETIMEDOUT')
      expect(redisInstances).toHaveLength(index + 2)
    }
  })

  it('shares backoff between caller-owned probes and cached clients', async () => {
    const { getRedis } = await importWithResolver()
    connectErrors = ['connect ETIMEDOUT']
    const url = 'redis://unreachable.example.com:6379'

    await expect(
      getRedis('conn-shared', url, 'Shared', undefined, { cache: false })
    ).rejects.toThrow('connect ETIMEDOUT')
    await expect(getRedis('conn-shared', url, 'Shared')).rejects.toThrow('connect ETIMEDOUT')
    expect(redisInstances).toHaveLength(1)

    // And in the other direction: a failed cached client holds off the next probe.
    setSystemTime(new Date(Date.now() + 5_000))
    await expect(getRedis('conn-shared', url, 'Shared')).rejects.toThrow('connect ETIMEDOUT')
    await expect(
      getRedis('conn-shared', url, 'Shared', undefined, { cache: false })
    ).rejects.toThrow('connect ETIMEDOUT')
    expect(redisInstances).toHaveLength(2)
  })

  it('resets backoff after a successful connection', async () => {
    const { getRedis } = await importWithResolver()
    connectErrors = ['connect ETIMEDOUT']
    const url = 'redis://flaky.example.com:6379'
    const start = Date.now()

    await expect(
      getRedis('conn-flaky', url, 'Flaky', undefined, { cache: false })
    ).rejects.toThrow()
    setSystemTime(new Date(start + 5_000))
    await expect(
      getRedis('conn-flaky', url, 'Flaky', undefined, { cache: false })
    ).rejects.toThrow()

    connectErrors = []
    setSystemTime(new Date(start + 15_000))
    await getRedis('conn-flaky', url, 'Flaky', undefined, { cache: false })

    // The next failure starts again from the 5s window rather than 20s.
    connectErrors = ['connect ETIMEDOUT']
    await expect(
      getRedis('conn-flaky', url, 'Flaky', undefined, { cache: false })
    ).rejects.toThrow()
    setSystemTime(new Date(start + 20_000))
    await expect(
      getRedis('conn-flaky', url, 'Flaky', undefined, { cache: false })
    ).rejects.toThrow()
    expect(redisInstances).toHaveLength(5)
  })

  it('reports the underlying error instead of "Connection is closed"', async () => {
    const { getRedis } = await importWithResolver()
    connectErrors = ['connect ECONNREFUSED 34.200.87.98:24799']

    await expect(getRedis('conn-refused', 'redis://refused.example.com:24799')).rejects.toThrow(
      'Failed to connect to Redis (conn-refused): connect ECONNREFUSED 34.200.87.98:24799'
    )
  })

  it('keeps permanent failures in cooldown for at least 30 seconds', async () => {
    const { getRedis } = await importWithResolver()
    connectErrors = ['NOAUTH Authentication required.']
    const url = 'redis://locked.example.com:6379'
    const start = Date.now()

    await expect(getRedis('conn-auth', url)).rejects.toThrow('NOAUTH')
    setSystemTime(new Date(start + 29_999))
    await expect(getRedis('conn-auth', url)).rejects.toThrow('NOAUTH')
    expect(redisInstances).toHaveLength(1)

    setSystemTime(new Date(start + 30_000))
    await expect(getRedis('conn-auth', url)).rejects.toThrow('NOAUTH')
    expect(redisInstances).toHaveLength(2)
  })

  it('keeps a permanent error as the cause when generic errors follow it', async () => {
    const { getRedis } = await importWithResolver()
    connectErrors = ['NOAUTH Authentication required.', 'Connection is closed.']

    await expect(getRedis('conn-noauth', 'redis://locked.example.com:6379')).rejects.toThrow(
      'Failed to connect to Redis (conn-noauth): NOAUTH Authentication required.'
    )
  })

  it('rejects queues on unresolvable hosts without creating them, then backs off', async () => {
    const { getQueue } = await importWithResolver()
    unresolvableHosts.add('deleted-review-app.example.com')
    const url = 'redis://deleted-review-app.example.com:6379'

    await expect(getQueue('conn-queue-dns', url, 'email')).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      message:
        'Failed to connect to Redis (conn-queue-dns): getaddrinfo ENOTFOUND deleted-review-app.example.com',
    })
    await expect(getQueue('conn-queue-dns', url, 'billing')).rejects.toThrow('ENOTFOUND')

    expect(queueInstances).toHaveLength(0)
    expect(resolvedHosts).toEqual(['deleted-review-app.example.com'])
  })

  it('does not rebuild a queue during the cooldown after a permanent error', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://locked.example.com:6379'
    const start = Date.now()

    const queue = await getQueue('conn-queue-auth', url, 'email')
    redisInstances[0]?.emit('error', new Error('NOAUTH Authentication required.'))

    setSystemTime(new Date(start + 29_999))
    await expect(getQueue('conn-queue-auth', url, 'email')).rejects.toThrow('NOAUTH')
    expect(redisInstances).toHaveLength(1)

    setSystemTime(new Date(start + 30_000))
    expect(await getQueue('conn-queue-auth', url, 'email')).not.toBe(queue)
    expect(redisInstances).toHaveLength(2)
  })

  it('evicts a queue whose connection ended and rebuilds it after the backoff', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://outage.example.com:6379'
    const start = Date.now()

    const queue = await getQueue('conn-queue-end', url, 'email')
    redisInstances[0]?.emit('error', new Error('connect ECONNREFUSED 10.0.0.1:6379'))
    redisInstances[0]?.endConnection()
    await flushPromises()

    expect(queueInstances[0]?.closed).toBe(true)
    setSystemTime(new Date(start + 4_999))
    await expect(getQueue('conn-queue-end', url, 'email')).rejects.toMatchObject({
      code: 'REDIS_UNAVAILABLE',
      message: 'Failed to connect to Redis (conn-queue-end): connect ECONNREFUSED 10.0.0.1:6379',
    })
    expect(redisInstances).toHaveLength(1)

    setSystemTime(new Date(start + 5_000))
    expect(await getQueue('conn-queue-end', url, 'email')).not.toBe(queue)
    expect(redisInstances).toHaveLength(2)
  })

  it('keeps the transport error as the cause when "Connection is closed" follows it', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://refused-queue.example.com:6379'

    await getQueue('conn-queue-cause', url, 'email')
    redisInstances[0]?.emit('error', new Error('connect ECONNREFUSED 10.0.0.1:6379'))
    redisInstances[0]?.emit('error', new Error('Connection is closed.'))
    redisInstances[0]?.endConnection()

    await expect(getQueue('conn-queue-cause', url, 'email')).rejects.toThrow(
      'Failed to connect to Redis (conn-queue-cause): connect ECONNREFUSED 10.0.0.1:6379'
    )
  })

  it('rejects without building a queue when the connection never opens', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://never-up.example.com:6379'
    const start = Date.now()
    connectErrors = ['connect ETIMEDOUT']

    await expect(getQueue('conn-queue-never', url, 'email')).rejects.toThrow('connect ETIMEDOUT')
    await expect(getQueue('conn-queue-never', url, 'email')).rejects.toThrow('connect ETIMEDOUT')
    expect(redisInstances).toHaveLength(1)

    setSystemTime(new Date(start + 5_000))
    connectErrors = []
    await getQueue('conn-queue-never', url, 'email')
    expect(queueInstances).toHaveLength(1)
  })

  it('backs off when BullMQ cannot start on an open client', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://no-info.example.com:6379'
    const start = Date.now()
    queueStartError = "NOPERM this user has no permissions to run the 'info' command"

    await getQueue('conn-queue-start', url, 'email')
    await flushPromises()

    expect(queueInstances[0]?.closed).toBe(true)
    await expect(getQueue('conn-queue-start', url, 'email')).rejects.toThrow('NOPERM')

    queueStartError = null
    setSystemTime(new Date(start + 5_000))
    await getQueue('conn-queue-start', url, 'email')
    expect(queueInstances).toHaveLength(2)
    expect(redisInstances).toHaveLength(1)
  })

  it('backs off exponentially while the connection keeps failing', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://still-down.example.com:6379'
    const start = Date.now()

    await getQueue('conn-queue-down', url, 'email')
    redisInstances[0]?.endConnection()

    connectErrors = ['connect ECONNREFUSED 10.0.0.1:6379']
    setSystemTime(new Date(start + 5_000))
    await expect(getQueue('conn-queue-down', url, 'email')).rejects.toThrow('ECONNREFUSED')

    setSystemTime(new Date(start + 14_999))
    await expect(getQueue('conn-queue-down', url, 'email')).rejects.toThrow('ECONNREFUSED')
    expect(redisInstances).toHaveLength(2)

    connectErrors = []
    setSystemTime(new Date(start + 15_000))
    await getQueue('conn-queue-down', url, 'email')
    expect(redisInstances).toHaveLength(3)
  })

  it('drops every queue of an ended connection and counts one failure', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://many-queues.example.com:6379'
    const start = Date.now()

    for (const name of ['email', 'billing', 'reports', 'webhooks']) {
      await getQueue('conn-queue-many', url, name)
    }
    redisInstances[0]?.endConnection()
    await flushPromises()
    expect(queueInstances.every((queue) => queue.closed)).toBe(true)

    // Four separate failures would have pushed the window out to 40s.
    setSystemTime(new Date(start + 5_000))
    await getQueue('conn-queue-many', url, 'email')
    expect(queueInstances).toHaveLength(5)
  })

  it('resets the backoff once the connection recovers', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://recovered.example.com:6379'
    const start = Date.now()

    await getQueue('conn-queue-recovered', url, 'email')
    redisInstances[0]?.endConnection()

    setSystemTime(new Date(start + 5_000))
    await getQueue('conn-queue-recovered', url, 'email')
    redisInstances[1]?.endConnection()

    // The next outage starts again from the 5s window rather than 10s.
    setSystemTime(new Date(start + 10_000))
    await getQueue('conn-queue-recovered', url, 'email')
    expect(queueInstances).toHaveLength(3)
  })

  it('does not evict a replacement when an evicted client ends again', async () => {
    const { getQueue } = await importWithResolver()
    const url = 'redis://locked-then-open.example.com:6379'
    const start = Date.now()

    await getQueue('conn-queue-replaced', url, 'email')
    redisInstances[0]?.emit('error', new Error('NOAUTH Authentication required.'))

    setSystemTime(new Date(start + 30_000))
    const replacement = await getQueue('conn-queue-replaced', url, 'email')
    redisInstances[0]?.emit('end')
    await flushPromises()

    expect(await getQueue('conn-queue-replaced', url, 'email')).toBe(replacement)
    expect(queueInstances[1]?.closed).toBe(false)
  })

  it('gives up on a host that accepts the connection but never answers', async () => {
    jest.useFakeTimers()
    try {
      const { getRedis } = await importWithResolver()
      connectHangs = true
      const attempt = getRedis('conn-silent', 'redis://127.0.0.1:6379')
      attempt.catch(() => {})
      // Let the lookup and constructor run before the deadline passes.
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
      jest.advanceTimersByTime(20_000)

      await expect(attempt).rejects.toThrow('Timed out waiting for Redis to respond')
      expect(redisInstances[0]?.disconnects).toBeGreaterThan(0)
    } finally {
      jest.useRealTimers()
    }
  })

  describe('in the log', () => {
    const lines: string[] = []
    let spies: Array<{ mockRestore(): void }> = []
    const minute = 60_000

    beforeEach(() => {
      lines.length = 0
      const write = (line: string) => void lines.push(line)
      spies = [
        spyOn(console, 'error').mockImplementation(write),
        spyOn(console, 'log').mockImplementation(write),
      ]
    })

    afterEach(() => {
      for (const spy of spies) spy.mockRestore()
    })

    it('reports a Redis that stays away once, whoever asks for it, and its return', async () => {
      const { getQueue, getRedis } = await importWithResolver()
      const url = 'redis://unreachable.example.com:6379'
      const start = Date.now()
      connectErrors = ['connect ETIMEDOUT', 'Connection is closed.']

      for (let index = 0; index < 120; index++) {
        setSystemTime(new Date(start + index * minute))
        // As the alert monitor does: a client of its own for INFO, then the shared one.
        await getRedis('conn-log', url, 'Orders', undefined, { cache: false }).catch(() => {})
        await getQueue('conn-log', url, 'email').catch(() => {})
      }
      expect(redisInstances.length).toBeGreaterThan(20)
      expect(lines.splice(0)).toEqual([
        '❌ Redis unavailable (Orders, conn-log): connect ETIMEDOUT',
      ])

      connectErrors = []
      setSystemTime(new Date(start + 180 * minute))
      await getRedis('conn-log', url, 'Orders')
      expect(lines).toEqual([
        '✅ Redis available again (Orders, conn-log) after 3 h',
        '✅ Connected to Redis: Orders',
      ])
    })

    it('names the cause when every address of a host failed', async () => {
      const { getRedis } = await importWithResolver()
      const client = await getRedis('conn-many', 'redis://many.example.com', 'Many')
      lines.length = 0
      const refused = ['192.0.2.1', '192.0.2.2'].map(
        (address) => new Error(`connect ECONNREFUSED ${address}:6379`)
      )
      client.emit('error', new AggregateError(refused))
      expect(lines).toEqual([
        '❌ Redis unavailable (Many, conn-many): connect ECONNREFUSED 192.0.2.1:6379',
      ])
    })

    it('keeps a Redis that refuses further clients apart from one that is down', async () => {
      const { getQueue, getRedis } = await importWithResolver()
      const url = 'redis://full.example.com:6379'
      const start = Date.now()
      await getRedis('conn-full', url, 'Full')
      lines.length = 0

      connectErrors = ['ERR max number of clients reached']
      for (let index = 0; index < 60; index++) {
        setSystemTime(new Date(start + index * minute))
        await getRedis('conn-full', url, 'Full', undefined, { cache: false }).catch(() => {})
        await getRedis('conn-full', url, 'Full')
      }
      expect(lines.splice(0)).toEqual([
        '❌ Redis unavailable (Full, conn-full): ERR max number of clients reached',
      ])

      // The shared client still works, so trouble with its queues is news of its own.
      queueStartError = "NOPERM this user has no permissions to run the 'info' command"
      setSystemTime(new Date(start + 65 * minute))
      await getQueue('conn-full', url, 'email')
      await flushPromises()
      expect(lines.splice(0)).toEqual([`❌ Queues unavailable (conn-full): ${queueStartError}`])

      connectErrors = []
      setSystemTime(new Date(start + 180 * minute))
      await getRedis('conn-full', url, 'Full', undefined, { cache: false })
      expect(lines).toEqual(['✅ Redis available again (Full, conn-full) after 3 h'])
    })

    it('reports a server that hangs up without an error, but not a client that was closed', async () => {
      const { closeRedisConnection, getRedis } = await importWithResolver()
      const url = 'redis://hangs-up.example.com:6379'
      const lost = await getRedis('conn-hangup', url, 'Hangs up')
      lines.length = 0
      ;(lost as unknown as { endConnection(): void }).endConnection()
      await getRedis('conn-hangup', url, 'Hangs up').catch(() => {})
      expect(lines).toEqual(['❌ Redis unavailable (Hangs up, conn-hangup): Connection is closed.'])

      await getRedis('conn-closed', url, 'Closed')
      lines.length = 0
      closeRedisConnection('conn-closed')
      await flushPromises()
      expect(lines).toEqual([])
    })

    it('reports a host that does not resolve', async () => {
      const { getRedis } = await importWithResolver()
      unresolvableHosts.add('gone.example.com')
      for (let index = 0; index < 3; index++) {
        await getRedis('conn-gone', 'redis://gone.example.com', 'Gone').catch(() => {})
      }
      expect(lines).toEqual([
        '❌ Redis unavailable (Gone, conn-gone): getaddrinfo ENOTFOUND gone.example.com',
      ])
    })

    it('reports queues that cannot start once, although the client connects every time', async () => {
      const { getQueue, getRedis } = await importWithResolver()
      const url = 'redis://no-info.example.com:6379'
      const start = Date.now()
      queueStartError = "NOPERM this user has no permissions to run the 'info' command"

      for (let index = 0; index < 30; index++) {
        setSystemTime(new Date(start + index * minute))
        await getRedis('conn-noperm', url, 'Limited', undefined, { cache: false }).catch(() => {})
        await getQueue('conn-noperm', url, 'email').catch(() => {})
        await flushPromises()
      }
      expect(lines.filter((line) => line.includes('NOPERM'))).toHaveLength(1)
      expect(lines.some((line) => line.includes('again'))).toBe(false)
    })
  })

  describe('in Durabull Cloud', () => {
    const mutableEnv = env as { DURABULL_CLOUD?: boolean }
    const originalCloud = mutableEnv.DURABULL_CLOUD
    const refusal = {
      code: 'REDIS_UNAVAILABLE',
      problem: 'internal_address',
      publicMessage: expect.stringContaining('public address'),
    }

    beforeEach(() => {
      mutableEnv.DURABULL_CLOUD = true
    })

    afterEach(() => {
      mutableEnv.DURABULL_CLOUD = originalCloud
    })

    it('never dials an internal address', async () => {
      const { getQueue, getRedis } = await importWithResolver()
      await expect(getRedis('conn-local', 'redis://127.0.0.1:6379')).rejects.toMatchObject(refusal)

      addresses = ['8.8.8.8', '10.0.0.5']
      const url = 'redis://internal.example.com:6379'
      await expect(getRedis('conn-name', url)).rejects.toMatchObject(refusal)
      // The same answer while it backs off
      await expect(getQueue('conn-name', url, 'email')).rejects.toMatchObject(refusal)
      expect(redisInstances).toHaveLength(0)
    })

    it('does not follow DNS to an internal address when it reconnects', async () => {
      const { getRedis } = await importWithResolver()
      const url = 'redis://rebind.example.com:6379'
      const client = await getRedis('conn-rebind', url)
      const { Connector } = client.options as { Connector?: ConnectorConstructor }
      if (!Connector) throw new Error('The client connects without a check')

      addresses = ['127.0.0.1']
      const dial = new Connector({ host: 'rebind.example.com', port: 6379 }).connect(() => {})
      const error = await dial.then(
        () => null,
        (reason) => reason
      )
      expect(error).toMatchObject({ problem: 'internal_address' })

      // Mirrors ioredis, which gives a client up when its connector rejects.
      client.emit('error', error)
      ;(client as unknown as { endConnection(): void }).endConnection()
      await expect(getRedis('conn-rebind', url)).rejects.toMatchObject(refusal)
      expect(redisInstances).toHaveLength(1)
    })

    it('connects to a public address', async () => {
      const { getRedis } = await importWithResolver()
      await getRedis('conn-public', 'rediss://redis.example.com:6380')
      expect(redisInstances).toHaveLength(1)
    })
  })
})

describe('redis client reuse and release', () => {
  const url = 'redis://127.0.0.1:6379'
  const start = new Date('2026-10-28T00:00:00Z').getTime()
  const minutes = (count: number) => setSystemTime(new Date(start + count * 60_000))

  beforeEach(() => {
    queueInstances.length = 0
    redisInstances.length = 0
    connectErrors = []
    connectHangs = false
    queueStartError = null
    minutes(0)
  })

  afterEach(() => {
    setSystemTime()
  })

  it('opens one client for every queue and scan of a connection', async () => {
    const { getQueue, getRedis } = await importFreshRedis()

    await Promise.all(
      Array.from({ length: 50 }, (_, index) => getQueue('conn-one', url, `queue-${index}`))
    )
    const client = await getRedis('conn-one', url)

    expect(redisInstances).toHaveLength(1)
    expect(queueInstances).toHaveLength(50)
    expect(queueInstances.every((queue) => Object.is(queue.opts.connection, client))).toBe(true)
  })

  it('builds a queue once when several callers ask for it together', async () => {
    const { getQueue } = await importFreshRedis()

    const [first, second] = await Promise.all([
      getQueue('conn-race', url, 'email'),
      getQueue('conn-race', url, 'email'),
    ])

    expect(second).toBe(first)
    expect(queueInstances).toHaveLength(1)
  })

  it('releases an idle queue but keeps the client its other queues use', async () => {
    const { getQueue } = await importFreshRedis()
    await getQueue('conn-idle', url, 'idle')
    const busy = await getQueue('conn-idle', url, 'busy')

    for (const minute of [2, 4]) {
      minutes(minute)
      await getQueue('conn-idle', url, 'busy')
    }
    await flushPromises()
    expect(queueInstances[0]?.closed).toBe(false)

    minutes(6)
    expect(await getQueue('conn-idle', url, 'busy')).toBe(busy)
    await flushPromises()
    expect(queueInstances[0]).toMatchObject({ name: 'idle', closed: true, schedulerClosed: true })
    expect(queueInstances[1]?.closed).toBe(false)
    expect(redisInstances[0]?.quits).toBe(0)
  })

  it('closes an idle client without starting a backoff', async () => {
    const { getQueue } = await importFreshRedis()
    await getQueue('conn-left', url, 'email')

    minutes(31)
    await getQueue('conn-other', url, 'email')
    await flushPromises()
    expect(redisInstances[0]?.quits).toBe(1)
    expect(queueInstances[0]?.closed).toBe(true)

    await getQueue('conn-left', url, 'email')
    expect(redisInstances).toHaveLength(3)
  })

  it('closes only the clients of a connection that was deleted or changed', async () => {
    const { closeRedisConnection, getQueue } = await importFreshRedis()
    await getQueue('conn-deleted', url, 'email')
    const kept = await getQueue('conn-kept', url, 'email')

    closeRedisConnection('conn-deleted')
    await flushPromises()

    expect(redisInstances.map((redis) => redis.quits)).toEqual([1, 0])
    expect(queueInstances.map((queue) => queue.closed)).toEqual([true, false])
    expect(await getQueue('conn-kept', url, 'email')).toBe(kept)
    // A deliberate close is not an outage, so the connection can be used again at once.
    await getQueue('conn-deleted', url, 'email')
    expect(redisInstances).toHaveLength(3)
  })
})

describe('opening a queue by name', () => {
  const url = 'redis://localhost:6379/0'

  beforeEach(() => {
    queueInstances.length = 0
    metaReads.length = 0
  })
  afterEach(() => {
    existsReply = 1
    metaReply = {}
  })

  it('refuses a missing queue, also when it was opened before', async () => {
    const { getQueue } = await importFreshRedis()
    existsReply = 0
    await expect(getQueue('conn-1', url, 'ghost')).rejects.toMatchObject({
      name: 'QueueNotFoundError',
      status: 404,
      code: 'not_found',
    })
    expect(queueInstances).toHaveLength(0)

    existsReply = 1
    await getQueue('conn-1', url, 'emails')
    existsReply = 0
    await expect(getQueue('conn-1', url, 'emails')).rejects.toThrow('does not exist')
  })

  it('never lets BullMQ write when it opens one', async () => {
    const { getQueue } = await importFreshRedis()
    existsReply = 0
    await getQueue('conn-1', url, 'ghost', 'bull', undefined, { allowMissing: true })
    expect(queueInstances[0]?.opts).toMatchObject({ skipMetasUpdate: true })
  })

  it('reads the queue instead when the Redis user may not run EXISTS', async () => {
    const { getQueue } = await importFreshRedis()
    existsReply = new Error("NOPERM User x has no permissions to run the 'exists' command")
    await expect(getQueue('conn-1', url, 'ghost')).rejects.toThrow('does not exist')
    metaReply = { version: 'bullmq:5' }
    expect((await getQueue('conn-1', url, 'emails')).name).toBe('emails')
    expect(metaReads).toEqual(['bull:ghost:meta', 'bull:emails:meta'])
  })

  it('reports any other failure as it is', async () => {
    const { getQueue } = await importFreshRedis()
    existsReply = new Error('The private Redis connector is offline.')
    await expect(getQueue('conn-1', url, 'emails')).rejects.toBe(existsReply)
    expect(metaReads).toEqual([])
  })
})
