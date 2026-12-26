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
import { Queue, Worker } from 'bullmq'
import { Hono } from 'hono'
import { Redis } from 'ioredis'
import alertsRoutes from '../routes/alerts'
import { createWorkerNames, readQueueSignals } from './alert-signal-sample'
import { readSuggestionFacts } from './alert-suggestions'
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
    return (await readQueueSignals(queue, signals, createWorkerNames()))?.waiting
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
      failuresEstimated: false,
    })

    await queue.pause()
    expect(await backlogOf(queue)).toBe(0)
    expect((await facts()).mostWaiting).toBe(1)
  })

  it('answers GET /alerts/suggestions with what the Backlog rule counts', async () => {
    const connectionId = randomUUID()
    const directory = await mkdtemp(join(tmpdir(), 'durabull-suggestions-'))
    const previous = process.env.DURABULL_PGLITE_DIR
    process.env.DURABULL_PGLITE_DIR = directory
    await closeDb()
    try {
      const db = await getDb()
      const now = new Date()
      const dates = { createdAt: now, updatedAt: now }
      await db.insert(organization).values({ id: 'org', name: 'Org', slug: 'org', ...dates })
      await db.insert(redisConnection).values({
        id: connectionId,
        name: 'Redis',
        url: url ?? '',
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
      const [busy, quiet] = queues
      await busy.addBulk(Array.from({ length: 40 }, () => ({ name: 'waiting', data: {} })))
      await busy.addBulk([1, 2, 3].map((priority) => ({ name: 'p', data: {}, opts: { priority } })))
      await busy.addBulk([1, 2].map((delay) => ({ name: 'due', data: {}, opts: { delay } })))
      await busy.add('later', {}, { delay: 3_600_000 })
      await quiet.add('one', {})
      await new Promise((resolve) => setTimeout(resolve, 20))

      const app = new Hono()
        .use('*', async (c, next) => {
          c.set('connectionId', connectionId)
          c.set('connectionUrl', url ?? '')
          c.set('connectionName', 'Redis')
          c.set('organizationId', 'org')
          await next()
        })
        .route('/', alertsRoutes)
      const response = await app.request('/suggestions')
      const { mostWaiting } = (await response.json()) as { mostWaiting: number }
      const counted = await Promise.all(queues.map(backlogOf))
      expect(counted).toEqual([45, 1])
      expect(mostWaiting).toBe(Math.max(...counted.map(Number)))
    } finally {
      closeRedisConnection(connectionId)
      await closeDb()
      if (previous === undefined) delete process.env.DURABULL_PGLITE_DIR
      else process.env.DURABULL_PGLITE_DIR = previous
      await rm(directory, { recursive: true, force: true })
    }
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
    expect(await facts([measured])).toMatchObject({
      mostFailuresLastHour: 6,
      failuresEstimated: false,
    })
    // Two are left, all of them recent: at least two in five minutes, projected to an hour.
    expect(await trimmed.getFailedCount()).toBe(2)
    expect(await facts([trimmed])).toMatchObject({
      mostFailuresLastHour: 24,
      failuresEstimated: true,
    })
  })

  it('does not guess about a queue it cannot read', async () => {
    const [queue] = queues
    await redis.set(`bull:${queue.name}:wait`, 'not a list')
    expect((await facts()).mostWaiting).toBeNull()
    await redis.del(`bull:${queue.name}:wait`)
  })
})
