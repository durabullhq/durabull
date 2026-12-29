import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Queue } from 'bullmq'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import IORedis from 'ioredis'
import { closeRedisConnection, getQueue } from '../lib/redis'
import dependenciesRoutes from './job-dependencies'
import jobMutationRoutes from './job-mutations'
import jobsRoutes from './jobs'
import queuesRoutes from './queues'
import scheduledJobsRoutes from './scheduled-jobs'

// BullMQ writes the keys that make a queue exist, so only a real Redis shows whether it did.
const redisUrl = process.env.DURABULL_TEST_REDIS_URL
const describeRedis = redisUrl ? describe : describe.skip

describeRedis('a queue that does not exist', () => {
  const connectionId = randomUUID()
  const prefix = `missing-${randomUUID()}`
  let redis: IORedis

  const app = new Hono()
    .use('*', async (c, next) => {
      c.set('connectionId', connectionId)
      c.set('connectionUrl', redisUrl!)
      c.set('connectionPrefix', prefix)
      c.set('organizationId', 'missing-queue-org')
      await next()
    })
    .route('/queues', queuesRoutes)
    .route('/queues', jobsRoutes)
    .route('/queues', jobMutationRoutes)
    .route('/queues', dependenciesRoutes)
    .route('/scheduled-jobs', scheduledJobsRoutes)
  app.onError((error, c) =>
    error instanceof HTTPException
      ? error.getResponse()
      : c.json({ error: 'Internal server error', message: String(error) }, 500)
  )

  const call = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  const keys = () => redis.keys(`${prefix}:*`)

  beforeAll(() => {
    redis = new IORedis(redisUrl!)
  })
  beforeEach(async () => {
    const left = await keys()
    if (left.length > 0) await redis.del(left)
  })
  afterAll(async () => {
    const left = await keys()
    if (left.length > 0) await redis.del(left)
    await closeRedisConnection(connectionId)
    await redis.quit()
  })

  it('is not created by opening, pausing and resuming it', async () => {
    const opened = await call('GET', '/queues/ghost')
    const paused = await call('POST', '/queues/ghost/pause')
    const resumed = await call('POST', '/queues/ghost/resume')
    await Bun.sleep(50)

    expect(await keys()).toEqual([])
    expect([opened.status, paused.status, resumed.status]).toEqual([404, 404, 404])
    expect(await opened.json()).toMatchObject({ code: 'queue_not_found' })
  })

  const scheduler = {
    schedulerId: 'nightly',
    name: 'report',
    schedule: { type: 'every', everyMs: 60_000 },
  }
  const requests: Array<[method: string, path: string, body?: unknown]> = [
    ['GET', '/queues/ghost/metrics'],
    ['GET', '/queues/ghost/flow-controls'],
    ['PUT', '/queues/ghost/flow-controls', { globalConcurrency: 5 }],
    ['POST', '/queues/ghost/flow-controls/clear-rate-limit'],
    ['POST', '/queues/ghost/clean', { status: 'completed' }],
    ['POST', '/queues/ghost/purge', { confirmName: 'ghost', statuses: ['all'] }],
    ['POST', '/queues/ghost/obliterate'],
    ['DELETE', '/queues/ghost', { confirmName: 'ghost' }],
    ['GET', '/queues/ghost/can-delete'],
    ['GET', '/queues/ghost/jobs'],
    ['GET', '/queues/ghost/jobs/1'],
    ['GET', '/queues/ghost/jobs/1/dependencies'],
    ['POST', '/queues/ghost/jobs/1/data', { data: {} }],
    ['POST', '/queues/ghost/jobs', { name: 'send', data: {} }],
    ['GET', '/scheduled-jobs/queue/ghost'],
    ['POST', '/scheduled-jobs/queue/ghost', scheduler],
    ['PUT', '/scheduled-jobs/queue/ghost/nightly', scheduler],
    ['DELETE', '/scheduled-jobs/queue/ghost/nightly'],
  ]
  for (const [method, path, body] of requests) {
    it(`is not created by ${method} ${path}`, async () => {
      const response = await call(method, path, body)
      await Bun.sleep(20)
      expect(await keys()).toEqual([])
      expect({ status: response.status, body: await response.json() }).toMatchObject({
        status: 404,
        body: { code: 'queue_not_found' },
      })
    })
  }

  it('does not come back when it was deleted while Durabull had it open', async () => {
    const queue = new Queue('emails', { connection: { url: redisUrl! }, prefix })
    await queue.waitUntilReady()
    await queue.add('send', {})
    expect((await call('GET', '/queues/emails')).status).toBe(200)

    await queue.obliterate({ force: true })
    await queue.close()

    expect((await call('POST', '/queues/emails/pause')).status).toBe(404)
    expect(await keys()).toEqual([])
  })

  it('is not created by a list that still names it', async () => {
    const queue = await getQueue(connectionId, redisUrl!, 'listed', prefix, undefined, {
      allowMissing: true,
    })
    expect(await queue.isPaused()).toBe(false)
    await Bun.sleep(20)
    expect(await keys()).toEqual([])
  })

  it('leaves the settings of a real queue alone, and still pauses, resumes and adds to it', async () => {
    const queue = new Queue('reports', {
      connection: { url: redisUrl! },
      prefix,
      streams: { events: { maxLen: 5 } },
    })
    await queue.waitUntilReady()
    await queue.add('send', {})
    const meta = await redis.hgetall(`${prefix}:reports:meta`)

    expect((await call('GET', '/queues/reports')).status).toBe(200)
    expect(await redis.hgetall(`${prefix}:reports:meta`)).toEqual(meta)

    expect((await call('POST', '/queues/reports/pause')).status).toBe(200)
    expect(await queue.isPaused()).toBe(true)
    expect((await call('POST', '/queues/reports/resume')).status).toBe(200)
    expect(await queue.isPaused()).toBe(false)
    expect((await call('POST', '/queues/reports/jobs', { name: 'send', data: {} })).status).toBe(
      200
    )
    expect(await queue.getWaitingCount()).toBe(2)
    await queue.close()
  })
})
