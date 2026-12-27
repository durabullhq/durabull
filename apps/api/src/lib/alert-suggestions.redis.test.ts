/**
 * Checks the counts behind the suggested alerts against real BullMQ queues, and that they agree
 * with what the Backlog rule counts. Run it with DURABULL_TEST_REDIS_URL set to an empty,
 * disposable Redis.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, getDb, organization, redisConnection, redisDiscoveredQueue } from '@durabull/dal'
import { env } from '@durabull/env'
import { Queue, Worker } from 'bullmq'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import alertsRoutes from '../routes/alerts'
import { createWorkerNames, readQueueSignals } from './alert-signal-sample'
import { readSuggestionFacts, type SuggestionFacts } from './alert-suggestions'
import { closeRedisConnection } from './redis'

const url = process.env.DURABULL_TEST_REDIS_URL
setDefaultTimeout(30_000)

describe.skipIf(!url)('facts behind the suggested alerts, from a real Redis', () => {
  let redis: Redis
  let queues: Queue[]

  beforeEach(() => {
    redis = new Redis(url ?? '', { maxRetriesPerRequest: null })
    queues = [1, 2].map(() => new Queue(`facts-${randomUUID()}`, { connection: redis }))
  })
  afterEach(async () => {
    for (const queue of queues) {
      await queue.obliterate({ force: true })
      await queue.close()
    }
    redis.disconnect()
  })

  const facts = (list = queues) =>
    readSuggestionFacts(
      redis,
      'bull',
      list.map((queue) => queue.name)
    )
  /** What the Backlog rule sees. */
  async function backlogOf(queue: Queue) {
    const signals = {
      workers: [],
      backlogs: [{ minWaiting: 1, backlogMinutes: 1 }],
      graceMinutes: null,
    }
    return (await readQueueSignals(queue, signals, createWorkerNames())).signals?.waiting
  }

  it('counts waiting jobs like the Backlog rule', async () => {
    const [queue, other] = queues
    await queue.addBulk(Array.from({ length: 5 }, () => ({ name: 'waiting', data: {} })))
    await queue.add('prioritized', {}, { priority: 3 })
    await queue.add('due', {}, { delay: 1 })
    await queue.add('later', {}, { delay: 3_600_000 })
    await other.add('one', {})
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await backlogOf(queue)).toBe(7)
    expect(await facts()).toEqual({
      hasSchedules: false,
      mostWaiting: 7,
      mostFailuresLastHour: 0,
      mostFailuresTenMinutes: 0,
      failuresEstimated: false,
      failuresUnclear: false,
      problem: null,
    })

    await queue.pause()
    expect(await backlogOf(queue)).toBe(0)
    expect((await facts()).mostWaiting).toBe(1)
  })

  /** Asks the route, with its own database and Redis connection. */
  async function askEndpoint(connectionUrl: string) {
    const connectionId = randomUUID()
    const directory = await mkdtemp(join(tmpdir(), 'durabull-suggestions-'))
    const previous = process.env.DURABULL_PGLITE_DIR
    process.env.DURABULL_PGLITE_DIR = directory
    // Otherwise it would write to a configured PostgreSQL.
    const mutableEnv = env as { DATABASE_URL?: string }
    const databaseUrl = mutableEnv.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    await closeDb()
    try {
      const db = await getDb()
      const now = new Date()
      const dates = { createdAt: now, updatedAt: now }
      await db.insert(organization).values({ id: 'org', name: 'Org', slug: 'org', ...dates })
      await db.insert(redisConnection).values({
        id: connectionId,
        name: 'Redis',
        url: connectionUrl,
        organizationId: 'org',
        ...dates,
      })
      await db.insert(redisDiscoveredQueue).values(
        queues.map(({ name }) => ({
          connectionId,
          name,
          state: 'confirmed' as const,
          lastDiscoveredAt: now,
          ...dates,
        }))
      )
      const app = new Hono()
        .use('*', async (c, next) => {
          c.set('connectionId', connectionId)
          c.set('connectionUrl', connectionUrl)
          c.set('connectionName', 'Redis')
          c.set('organizationId', 'org')
          await next()
        })
        .route('/', alertsRoutes)
      const response = await app.request('/suggestions')
      expect(response.status).toBe(200)
      return (await response.json()) as SuggestionFacts
    } finally {
      closeRedisConnection(connectionId)
      await closeDb()
      mutableEnv.DATABASE_URL = databaseUrl
      if (previous === undefined) delete process.env.DURABULL_PGLITE_DIR
      else process.env.DURABULL_PGLITE_DIR = previous
      await rm(directory, { recursive: true, force: true })
    }
  }

  /** Asks it as a Redis user with only these rights. */
  async function askAs(...rights: string[]) {
    const name = `limited-${randomUUID()}`
    await redis.call('ACL', 'SETUSER', name, 'on', '>secret', '&*', '-@all', ...rights)
    const address = new URL(url ?? '')
    address.username = name
    address.password = 'secret'
    try {
      return await askEndpoint(address.href)
    } finally {
      await redis.call('ACL', 'DELUSER', name)
    }
  }

  it('answers GET /alerts/suggestions with what the Backlog rule counts', async () => {
    const [busy, quiet] = queues
    await busy.addBulk(Array.from({ length: 40 }, () => ({ name: 'waiting', data: {} })))
    await busy.addBulk([1, 2, 3].map((priority) => ({ name: 'p', data: {}, opts: { priority } })))
    await busy.addBulk([1, 2].map((delay) => ({ name: 'due', data: {}, opts: { delay } })))
    await busy.add('later', {}, { delay: 3_600_000 })
    await quiet.add('one', {})
    await new Promise((resolve) => setTimeout(resolve, 20))

    const { mostWaiting } = await askEndpoint(url ?? '')
    const counted = await Promise.all(queues.map(backlogOf))
    expect(counted).toEqual([45, 1])
    expect(mostWaiting).toBe(Math.max(...counted.map(Number)))
  })

  it('works with the rights that BullMQ itself needs, and names a missing one', async () => {
    const [queue] = queues
    await queue.addBulk(Array.from({ length: 5 }, () => ({ name: 'waiting', data: {} })))
    await queue.upsertJobScheduler('nightly', { every: 3_600_000 })
    const forBullMq = [
      '+@read',
      '+@write',
      '+@blocking',
      '+@transaction',
      '+@scripting',
      '+@connection',
      '+@pubsub',
      '+info',
    ]
    const complete = await askAs('~*', ...forBullMq)
    expect(complete).toEqual(await askEndpoint(url ?? ''))
    expect(complete).toMatchObject({ hasSchedules: true, mostFailuresLastHour: 0, problem: null })

    expect(await askAs('~*', ...forBullMq, '-zcount')).toEqual({
      ...complete,
      mostWaiting: null,
      mostFailuresLastHour: null,
      mostFailuresTenMinutes: null,
      problem: 'The Redis user is not allowed to run ZCOUNT.',
    })
    expect(await askAs('~other:*', ...forBullMq)).toEqual({
      hasSchedules: null,
      mostWaiting: null,
      mostFailuresLastHour: null,
      mostFailuresTenMinutes: null,
      failuresEstimated: false,
      failuresUnclear: false,
      problem: 'The Redis user lacks a permission.',
    })
  })

  it('sees schedules and the failures of the last hour', async () => {
    const [queue] = queues
    const worker = new Worker(
      queue.name,
      async () => {
        throw new Error('no')
      },
      { connection: { url } }
    )
    await queue.addBulk(Array.from({ length: 3 }, () => ({ name: 'fails', data: {} })))
    for (let i = 0; i < 200 && (await queue.getFailedCount()) < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await worker.close()
    await redis.zadd(queue.keys.failed, Date.now() - 2 * 3_600_000, 'old')
    await queue.upsertJobScheduler('nightly', { every: 3_600_000 })
    expect(await facts()).toMatchObject({ hasSchedules: true, mostFailuresLastHour: 3 })
    await redis.zrem(queue.keys.failed, 'old')
  })

  it('sees failures that Redis no longer has', async () => {
    const [measured, trimmed] = queues
    const fail = async () => {
      throw new Error('no')
    }
    const connection = { url }
    const workers = [
      new Worker(measured.name, fail, { connection, metrics: { maxDataPoints: 120 } }),
      new Worker(trimmed.name, fail, { connection }),
    ]
    const failed = workers.map((worker) => {
      let count = 0
      worker.on('failed', () => {
        count += 1
      })
      return () => count
    })
    await measured.addBulk(
      Array.from({ length: 6 }, () => ({ name: 'gone', data: {}, opts: { removeOnFail: true } }))
    )
    await trimmed.addBulk(
      Array.from({ length: 6 }, () => ({ name: 'few', data: {}, opts: { removeOnFail: 2 } }))
    )
    for (let i = 0; i < 200 && failed.some((count) => count() < 6); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await Promise.all(workers.map((worker) => worker.close()))
    // Metrics and lists of a few seconds do not say what is normal, but how many there were.
    expect(await facts([measured])).toMatchObject({
      mostFailuresLastHour: 6,
      failuresUnclear: true,
    })
    expect(await trimmed.getFailedCount()).toBe(2)
    expect(await facts([trimmed])).toMatchObject({
      mostFailuresLastHour: 2,
      failuresUnclear: true,
    })
    // Four minutes later.
    const names = [measured.name, trimmed.name]
    const later = Date.now() + 4 * 60_000
    const [ofMetrics, ofList] = await Promise.all(
      names.map((name) => readSuggestionFacts(redis, 'bull', [name], later))
    )
    expect(ofMetrics.mostFailuresLastHour).toBeWithin(60, 91)
    expect(ofList.mostFailuresLastHour).toBeWithin(20, 31)
    for (const found of [ofMetrics, ofList]) {
      expect(found).toMatchObject({ failuresEstimated: true, failuresUnclear: false })
    }
  })

  it('does not guess about a queue it cannot read', async () => {
    const [queue] = queues
    await redis.set(`bull:${queue.name}:wait`, 'not a list')
    expect((await facts()).mostWaiting).toBeNull()
    await redis.del(`bull:${queue.name}:wait`)
  })
})
