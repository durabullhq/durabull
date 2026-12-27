/**
 * BullMQ on a real Redis, seen through the tunnel. Runs with DURABULL_TEST_REDIS_URL pointing at a
 * disposable Redis; the producer and the worker use it directly, like a customer's own services.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  alertCheckCursorRepository,
  alertRuleRepository,
  closeDb,
  redisConnectionRepository,
  redisConnectorRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { encodeFrame, FrameType } from '@durabull/redis-connector/protocol'
import { CONNECTOR_REDIS_URL } from '@durabull/utils/connector-url'
import { Queue, QueueEvents, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import { createApiApp } from '../app'
import { __alertMonitorTestUtils } from '../lib/alert-monitor'
import { resetAuthlessStateForTests } from '../lib/authless'
import { waitForQueueDiscovery } from '../lib/queue-discovery'
import { getRedis } from '../lib/redis'
import { connectorHub } from './hub'
import { ConnectorSession } from './session'
import {
  type RunningConnector,
  type RunningGateway,
  runConnector,
  runGateway,
  until,
} from './testing'

const redisUrl = process.env.DURABULL_TEST_REDIS_URL
const mutableEnv = env as Record<string, unknown>
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR
const QUEUE = 'emails'

describe.skipIf(!redisUrl)('BullMQ through the private Redis connector', () => {
  const prefix = `e2e-${randomUUID()}`
  let directory = ''
  let app: Awaited<ReturnType<typeof createApiApp>>['app']
  let gateway: RunningGateway
  let running: RunningConnector
  let direct: Redis
  let queue: Queue
  let worker: Worker
  let id = ''
  let token = ''
  let failing = true
  /** What the documentation recommends: a user of its own that only reaches the queues. */
  const user = `durabull-${prefix}`
  const connectorRedisUrl = () => {
    const url = new URL(redisUrl as string)
    url.username = user
    url.password = 'p@ss:word'
    return url.href
  }

  // biome-ignore lint/suspicious/noExplicitAny: every caller asserts on what it reads
  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const response = await app.request(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`)
    return JSON.parse(text)
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-connector-e2e-'))
    process.env.DURABULL_PGLITE_DIR = directory
    Object.assign(mutableEnv, {
      DATABASE_URL: undefined,
      DURABULL_AUTHLESS: true,
      DURABULL_CONNECTOR_ENABLED: true,
      DURABULL_ENV_CONNECTIONS: false,
      DURABULL_REDIS_URL_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    })
    await closeDb()
    resetAuthlessStateForTests()

    direct = new Redis(redisUrl as string, { maxRetriesPerRequest: null })
    await direct.call(
      'ACL',
      ...['SETUSER', user, 'reset', 'on', '>p@ss:word', `~${prefix}:*`],
      ...['+@all', '-@admin', '-@dangerous', '+info', '+client|list']
    )
    queue = new Queue(QUEUE, { connection: direct, prefix })
    worker = new Worker(
      QUEUE,
      async (job) => {
        await job.log(`sending to ${job.data.to}`)
        if (job.data.fail && failing) throw new Error('mailbox full')
        return { sent: true }
      },
      { connection: direct, prefix, metrics: { maxDataPoints: 60 } }
    )
    await queue.add('welcome', { to: 'ok@example.com' })
    await queue.add('welcome', { to: 'broken@example.com', fail: true })
    const deadline = Date.now() + 10_000
    while ((await queue.getJobCountByTypes('completed', 'failed')) < 2) {
      if (Date.now() > deadline) throw new Error('jobs did not finish')
      await Bun.sleep(20)
    }

    app = (await createApiApp({ enableLogging: false })).app
    gateway = await runGateway(redisConnectorRepository, { hub: connectorHub, shared: false })
    const created = await call('POST', '/connectors', { name: 'Private', prefix })
    id = created.connection.id
    token = created.token
    running = runConnector(gateway.url, token, connectorRedisUrl())
    await until(() => connectorHub.isOnline(id), 'connector online')
  }, 30_000)

  afterAll(async () => {
    running?.connector.stop()
    await gateway?.stop()
    await worker?.close()
    if (direct) {
      const keys = await direct.keys(`${prefix}:*`)
      if (keys.length > 0) await direct.del(...keys)
      await direct.call('ACL', 'DELUSER', user)
      direct.disconnect()
    }
    resetAuthlessStateForTests()
    await closeDb()
    for (const key of Object.keys(mutableEnv)) if (!(key in original)) delete mutableEnv[key]
    Object.assign(mutableEnv, original)
    if (originalDir) process.env.DURABULL_PGLITE_DIR = originalDir
    else delete process.env.DURABULL_PGLITE_DIR
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  it('checks Redis, finds the queue and counts its jobs', async () => {
    expect((await call('POST', `/connectors/${id}/check`)).ok).toBe(true)
    await call('POST', `/c/${id}/queues/discovery`)
    await waitForQueueDiscovery(id)
    const { queues } = await call('GET', `/c/${id}/queues`)
    expect(queues.map((entry: { name: string }) => entry.name)).toEqual([QUEUE])
  })

  it('lists jobs, shows logs, metrics and workers', async () => {
    const { jobs } = await call('GET', `/c/${id}/queues/${QUEUE}/jobs?status=failed`)
    expect(jobs).toHaveLength(1)
    expect(jobs[0].failedReason).toBe('mailbox full')
    const logs = await call('GET', `/c/${id}/queues/${QUEUE}/jobs/${jobs[0].id}/logs`)
    expect(JSON.stringify(logs)).toContain('sending to broken@example.com')
    const metrics = await call('GET', `/c/${id}/queues/${QUEUE}/metrics`)
    expect(JSON.stringify(metrics)).toContain('completed')
    expect(JSON.stringify(await call('GET', `/c/${id}/workers`))).toContain(QUEUE)
    expect(await call('GET', `/c/${id}/metrics`)).toBeTruthy()
  })

  it('adds and retries jobs that a real worker then processes', async () => {
    failing = false
    const events = new QueueEvents(QUEUE, { connection: direct.duplicate(), prefix })
    await events.waitUntilReady()
    try {
      const { jobs } = await call('GET', `/c/${id}/queues/${QUEUE}/jobs?status=failed`)
      await call('POST', `/c/${id}/queues/${QUEUE}/jobs/retry`, { jobIds: [jobs[0].id] })
      const job = await queue.getJob(jobs[0].id)
      expect(await job?.waitUntilFinished(events, 10_000)).toEqual({ sent: true })
      expect(await queue.getFailedCount()).toBe(0)
    } finally {
      await events.close()
    }
  })

  it('pauses and resumes the queue', async () => {
    await call('POST', `/c/${id}/queues/${QUEUE}/pause`)
    expect(await queue.isPaused()).toBe(true)
    await call('POST', `/c/${id}/queues/${QUEUE}/resume`)
    expect(await queue.isPaused()).toBe(false)
  })

  it('returns large jobs whole', async () => {
    await queue.pause()
    const text = 'ü€'.repeat(400_000)
    const job = await queue.add('large', { text })
    const shown = await call('GET', `/c/${id}/queues/${QUEUE}/jobs/${job.id}`)
    expect(JSON.stringify(shown)).toContain(text.slice(0, 1_000))
    await job.remove()
    await queue.resume()
  })

  it('is there again seconds after Durabull has room, however often it had none', async () => {
    const { limits } = connectorHub.budget
    const { streams, idleMs, busyMs } = limits
    const clock = Date.now
    let ahead = 0
    Date.now = () => clock() + ahead
    const connect = () => getRedis(id, CONNECTOR_REDIS_URL, undefined, undefined, { cache: false })
    try {
      const never = Number.POSITIVE_INFINITY
      Object.assign(limits, { streams: 0, idleMs: never, busyMs: never })
      for (let i = 0; i < 4; i += 1) {
        await expect(connect()).rejects.toMatchObject({ problem: 'connector_busy' })
        ahead += 5_001
      }
      Object.assign(limits, { streams, idleMs, busyMs })
      const redis = await connect()
      expect(await redis.ping()).toBe('PONG')
      redis.disconnect()
    } finally {
      Object.assign(limits, { streams, idleMs, busyMs })
      Date.now = clock
    }
  }, 15_000)

  it('checks alert rules while a large page of the same connection waits for its turn', async () => {
    const { budget } = connectorHub
    const { patienceMs } = budget.limits
    budget.limits.patienceMs = 60_000
    const socket = {
      sendBinary: () => 1,
      getBufferedAmount: () => 0,
      ping: () => 1,
      close() {},
      terminate() {},
    }
    const other = new ConnectorSession('other', 'hash', '1.0.0', socket, budget, 'other')
    await queue.pause()
    const jobs = await queue.addBulk(
      Array.from({ length: 6 }, () => ({ name: 'large', data: { text: 'x'.repeat(500_000) } }))
    )
    try {
      // Another organization has the turn and does not finish.
      const stalled = other.openStream()
      stalled.on('error', () => {})
      stalled.resume()
      other.receive(encodeFrame(FrameType.Opened, stalled.id))
      stalled.write('*1\r\n$4\r\nPING\r\n')
      other.receive(encodeFrame(FrameType.Data, stalled.id, Buffer.from('$9000000\r\n')))
      for (let i = 0; i < 40; i += 1) {
        other.receive(encodeFrame(FrameType.Data, stalled.id, Buffer.alloc(30_000, 'x')))
        await Bun.sleep(1)
      }
      await until(() => budget.hasTurn(stalled), 'the turn of the other')

      let shown = false
      const page = call('GET', `/c/${id}/queues/${QUEUE}/jobs?status=paused`).then((result) => {
        shown = true
        return result
      })
      const waits = () =>
        [...budget.streams].some((stream) => stream !== stalled && stream.repliesCost > 1_000_000)
      await until(waits, 'the page to wait')

      const connection = await redisConnectionRepository.findByIdUnsafe(id)
      const rule = await alertRuleRepository.create({
        organizationId: connection?.organizationId as string,
        connectionId: id,
        queueName: QUEUE,
        name: 'Failures',
        type: 'failure_threshold',
        config: { count: 5, windowMinutes: 5 },
        cooldownMinutes: 30,
      })
      const started = Date.now()
      await __alertMonitorTestUtils.processConnection(id, [rule], { collectRedisHealth: true })
      expect(Date.now() - started).toBeLessThan(5_000)
      const checked = await alertCheckCursorRepository.findByConnection(id)
      expect(checked.map(({ queueName }) => queueName)).toContain(QUEUE)
      expect(checked).toHaveLength(2)
      expect(shown).toBe(false)

      stalled.destroy()
      expect((await page).jobs.length).toBeGreaterThanOrEqual(jobs.length)
    } finally {
      budget.limits.patienceMs = patienceMs
      other.close(1000)
      for (const job of jobs) await job.remove()
      await queue.resume()
    }
  }, 40_000)

  describe('when the connection goes before the reply', () => {
    /** Stands between the connector and Redis, and loses the reply to the next command with this text. */
    let lossy: net.Server
    let armedFor: string | null = null
    let lose: (client: net.Socket) => void

    beforeAll(async () => {
      const target = new URL(redisUrl as string)
      lossy = net.createServer((client) => {
        const upstream = net.connect(Number(target.port || 6379), target.hostname)
        let lost = false
        client.on('data', (chunk) => {
          if (armedFor && chunk.includes(armedFor)) {
            armedFor = null
            lost = true
          }
          upstream.write(chunk)
        })
        upstream.on('data', (chunk) => {
          if (!lost) return void client.write(chunk)
          lost = false
          lose(client)
        })
        for (const socket of [client, upstream]) {
          socket.on('error', () => {})
          socket.on('close', () => {
            client.destroy()
            upstream.destroy()
          })
        }
      })
      await new Promise<void>((resolve) => lossy.listen(0, '127.0.0.1', resolve))
      const url = new URL(connectorRedisUrl())
      url.hostname = '127.0.0.1'
      url.port = String((lossy.address() as net.AddressInfo).port)
      await reconnect(url.href)
    })

    afterAll(async () => {
      await reconnect(connectorRedisUrl())
      lossy.close()
    })

    async function reconnect(url: string) {
      running.connector.stop()
      await until(() => !connectorHub.isOnline(id), 'connector gone')
      running = runConnector(gateway.url, token, url)
      await until(() => connectorHub.isOnline(id), 'connector online')
    }

    const ways: Array<[string, typeof lose]> = [
      [
        'Durabull needs the place for another organization',
        () => {
          const { budget } = connectorHub
          const { streams, busyMs } = budget.limits
          Object.assign(budget.limits, { streams: 0, busyMs: 0 })
          while (budget.makeRoomForStream('newcomer'));
          Object.assign(budget.limits, { streams, busyMs })
        },
      ],
      [
        'the tunnel is lost',
        () => {
          for (const session of connectorHub.all()) {
            connectorHub.remove(session)
            session.close(1012)
          }
        },
      ],
      ['Redis closes it', (client) => void client.end()],
    ]

    /** What the API answers when the reply to a command with `text` is lost. */
    async function losing(text: string, method: string, path: string, body?: unknown) {
      armedFor = text
      const logged: string[] = []
      const log = console.error
      console.error = (...parts: unknown[]) => void logged.push(parts.join(' '))
      let response: Response
      try {
        response = await app.request(`/api${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      } finally {
        console.error = log
      }
      expect(armedFor).toBeNull()
      // Where it happened, without names of queues or jobs.
      const line = logged.find((entry) => entry.startsWith('[redis]')) ?? ''
      expect(line).toStartWith(`[redis] ${method} /api/c/:connectionId/queues/:queueName/jobs`)
      expect(line).toContain(`(${path.split('/')[2]}): `)
      expect(line).not.toContain(text)
      if (line.includes('Connection is closed.')) expect(line).toContain('\n    at ')
      const { message } = (await response.json()) as { message?: string }
      return { status: response.status, message }
    }

    it.each(ways)('says that a job may have been added, and adds it once: %s', async (_, way) => {
      lose = way
      const name = `lossy-${ways.findIndex(([, other]) => other === way)}`
      const lossyQueue = new Queue(name, { connection: queue.opts.connection, prefix })
      try {
        const path = `/c/${id}/queues/${name}/jobs`
        expect(await losing('once-only', 'POST', path, { name: 'once-only', data: {} })).toEqual({
          status: 503,
          message:
            'The connection ended before Redis replied. The change may have been made; check before you repeat it.',
        })
        expect(await lossyQueue.getWaitingCount()).toBe(1)
        // Over a new connection, on which nothing is sent again.
        expect((await call('GET', `${path}?status=waiting`)).jobs).toHaveLength(1)
        expect(await lossyQueue.getWaitingCount()).toBe(1)
      } finally {
        await lossyQueue.close()
      }
    })

    it.each(ways)('does not say so for a page: %s', async (_, way) => {
      lose = way
      const [job] = await queue.getJobs(['completed'])
      const path = `/c/${id}/queues/${QUEUE}/jobs/${job?.id}`
      expect(await losing(`${QUEUE}:${job?.id}`, 'GET', path)).toEqual({
        status: 503,
        message: 'The connection ended before Redis replied. Try again.',
      })
      expect((await call('GET', path)).id).toBe(job?.id)
    })

    // The last one here: afterwards nobody listens any more.
    it('says the same for a Redis without a connector that does not come back', async () => {
      const url = new URL(redisUrl as string)
      url.hostname = '127.0.0.1'
      url.port = String((lossy.address() as net.AddressInfo).port)
      const created = await call('POST', '/connections', { name: 'Direct', url: url.href, prefix })
      lose = (client) => {
        lossy.close()
        client.destroy()
      }
      const path = `/c/${created.connection?.id ?? created.id}/queues/direct/jobs`
      expect(await losing('only-direct', 'POST', path, { name: 'only-direct', data: {} })).toEqual({
        status: 503,
        message:
          'The connection ended before Redis replied. The change may have been made; check before you repeat it.',
      })
    })
  })

  it('works again after the connector was restarted', async () => {
    const path = `/c/${id}/queues/${QUEUE}/jobs?status=completed`
    const before = await call('GET', path)
    expect(before.jobs.length).toBeGreaterThan(0)
    running.connector.stop()
    await until(() => !connectorHub.isOnline(id), 'connector gone')
    running = runConnector(gateway.url, token, connectorRedisUrl())
    // No waiting for the connector here: the request does that.
    const { jobs } = await call('GET', path)
    expect(jobs.length).toBe(before.jobs.length)
  })
})
