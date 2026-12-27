/**
 * Checks against a real Redis that the monitor does not bring a deleted queue back. Run it with
 * DURABULL_TEST_REDIS_URL set to an empty, disposable Redis.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AlertRule,
  alertEventRepository,
  alertRuleRepository,
  closeDb,
  getDb,
  organization,
  redisConnectionRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { Queue } from 'bullmq'
import { Redis } from 'ioredis'
import { __alertMonitorTestUtils as monitor } from './alert-monitor'
import { closeRedisConnection } from './redis'

const url = process.env.DURABULL_TEST_REDIS_URL
const ORG = 'alert-deleted-queue-org'
const mutableEnv = env as { DATABASE_URL?: string; DURABULL_REDIS_URL_ENCRYPTION_KEY?: string }
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR

setDefaultTimeout(60_000)

describe.skipIf(!url)('incidents of a queue that is gone from a real Redis', () => {
  let directory = ''
  let connectionId = ''
  let redis: Redis

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-alert-deleted-queue-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
    await closeDb()
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: now, updatedAt: now })
    const connection = await redisConnectionRepository.create({
      organizationId: ORG,
      name: 'Real Redis',
      url: url ?? '',
    })
    connectionId = connection.id
    redis = new Redis(url ?? '')
  })
  afterAll(async () => {
    closeRedisConnection(connectionId)
    redis.disconnect()
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalDir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = originalDir
    await rm(directory, { recursive: true, force: true })
  })

  /** An open incident of a rule for all queues. No queue is in the list of discovered ones. */
  async function openIncident(type: AlertRule['type'], config: object, context: object) {
    const queueName = `deleted-${randomUUID()}`
    const rule = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      name: 'All queues',
      type,
      config,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: ORG,
      connectionId,
      queueName,
      type,
      status: 'firing',
      summary: 'Test',
      context,
      firedAt: new Date(),
    })
    const read = () => alertEventRepository.findById(event.id, ORG)
    return { rule, event, queueName, read }
  }
  const keysOf = (queueName: string) => redis.keys(`bull:${queueName}:*`)
  /** BullMQ writes the key in the background, so give it the time. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

  const always = { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: false }

  it('end without creating it again', async () => {
    const { rule, queueName, read } = await openIncident('workers_missing', always, {})
    await monitor.processConnection(connectionId, [rule])
    await settle()
    expect((await read())?.status).toBe('resolved')
    expect(await keysOf(queueName)).toEqual([])
  })

  it('stay open while the queue exists', async () => {
    const { rule, queueName, read } = await openIncident('workers_missing', always, {})
    const queue = new Queue(queueName, { connection: { url } })
    await queue.waitUntilReady()
    await settle()
    await monitor.processConnection(connectionId, [rule])
    expect((await read())?.status).toBe('firing')
    await queue.obliterate({ force: true })
    await queue.close()
  })

  it('about a failed job do not create it either', async () => {
    const { event, queueName } = await openIncident('job_failed', {}, { jobId: '1' })
    expect(await monitor.autoResolveCompletedJobEvents(connectionId, [event])).toEqual([])
    await settle()
    expect(await keysOf(queueName)).toEqual([])
  })
})
