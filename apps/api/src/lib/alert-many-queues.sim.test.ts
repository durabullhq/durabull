/** One rule for hundreds of queues: messages, the limit on reading events, and database work. */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, setSystemTime } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AlertEvent,
  type AlertRule,
  alertCheckCursorRepository,
  alertDeliveryRepository,
  alertEventRepository,
  alertRuleRepository,
  closeDb,
  getDb,
  organization,
  redisConnectionRepository,
  redisDiscoveredQueue,
} from '@durabull/dal'
import * as emailModule from '@durabull/email'
import { env } from '@durabull/env'
import * as redisModule from './redis'
import { SimulatedQueue } from './simulated-queue'

const realRedis = { ...redisModule }
const realEmail = { ...emailModule }
const ORG = 'alert-many-queues-org'
const MINUTE = 60_000
const START = Date.parse('2026-03-02T08:00:20.000Z')

const mutableEnv = env as { DATABASE_URL?: string; DURABULL_REDIS_URL_ENCRYPTION_KEY?: string }
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''
let connectionId = ''
let sent: Array<{ queueName: string; summary: string }> = []
let mailWorks = true
let queues = new Map<string, SimulatedQueue>()

async function setUp(count: number) {
  setSystemTime(START - 60 * MINUTE)
  const connection = await redisConnectionRepository.create({
    organizationId: ORG,
    name: `Synthetic ${randomUUID()}`,
    url: 'redis://localhost:6379',
  })
  connectionId = connection.id
  queues = new Map(
    Array.from({ length: count }, (_, index) => [
      `queue-${String(index).padStart(3, '0')}`,
      new SimulatedQueue(),
    ])
  )
  const db = await getDb()
  await db
    .insert(redisDiscoveredQueue)
    .values([...queues.keys()].map((name) => ({ connectionId, name })))
  mock.module('./redis', () => ({
    ...realRedis,
    getQueue: async (_id: string, _url: string, name: string) => queues.get(name),
  }))
  const rule = await alertRuleRepository.create({
    organizationId: ORG,
    connectionId,
    queueName: null,
    name: 'Queue stalled',
    type: 'queue_stalled',
    config: { stalledMinutes: 5 },
    notificationChannels: [{ type: 'email', target: 'a@example.test' }],
  })
  const { __alertMonitorTestUtils } = await import('./alert-monitor')
  let minute = 0
  return {
    rule,
    poll: async (rules: AlertRule[] = [rule]) => {
      setSystemTime(START + minute * MINUTE)
      minute += 1
      sent = []
      await __alertMonitorTestUtils.processConnection(connectionId, rules)
      return sent
    },
    sweep: () => __alertMonitorTestUtils.processDueAlertDeliveries(),
    events: () => alertEventRepository.findByRule(rule.id, { offset: 0, limit: 1_000 }),
  }
}

const open = (events: AlertEvent[]) => events.filter((event) => event.status === 'firing')

describe('one rule for many queues', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-alert-many-queues-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
    await closeDb()
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: now, updatedAt: now })
    mock.module('@durabull/email', () => ({
      ...realEmail,
      isEmailConfigured: () => true,
      sendAlertNotificationEmail: async (mail: { queueName: string; summary: string }) => {
        if (!mailWorks) throw new Error('Mail provider is unavailable')
        sent.push(mail)
      },
    }))
  })
  afterEach(() => {
    setSystemTime()
    mailWorks = true
    mock.restore()
  })
  afterAll(async () => {
    mock.module('@durabull/email', () => realEmail)
    mock.module('./redis', () => realRedis)
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalDir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = originalDir
    await rm(directory, { recursive: true, force: true })
  })

  it('opens every incident but sends a handful of messages, once', async () => {
    const { poll, events } = await setUp(60)
    for (const queue of queues.values()) queue.waiting = 1
    for (const queue of queues.values()) queue.emit('waiting', START - 60 * MINUTE)
    for (let index = 0; index < 5; index += 1) expect(await poll()).toEqual([])
    const messages = await poll()
    expect(messages).toHaveLength(4)
    expect(open(await events())).toHaveLength(60)
    expect(messages[3]?.summary).toContain('also fired for 56 other queues')
    expect(messages[3]?.summary).toContain('and 46 more')
    expect(messages.slice(0, 3).some(({ summary }) => summary.includes('also fired'))).toBe(false)

    // Open and announced incidents cost nothing but the usual checkpoint.
    const statements = countCalls()
    for (let index = 0; index < 3; index += 1) expect(await poll()).toEqual([])
    expect(statements()).toEqual({ upsert: 0, patchSnapshot: 0, findRule: 0, findActiveFiring: 0 })

    for (const queue of queues.values()) queue.waiting = 0
    expect(await poll()).toEqual([])
    expect(open(await events())).toHaveLength(0)
  }, 60_000)

  it('announces everything once after a crash between incident and message', async () => {
    const { poll, events } = await setUp(12)
    for (const queue of queues.values()) queue.waiting = 1
    for (const queue of queues.values()) queue.emit('waiting', START - 60 * MINUTE)
    for (let index = 0; index < 5; index += 1) await poll()
    const together = alertEventRepository.announceTogether
    alertEventRepository.announceTogether = async () => {
      throw new Error('Process ended')
    }
    try {
      expect(await poll()).toHaveLength(3)
    } finally {
      alertEventRepository.announceTogether = together
    }
    expect(open(await events())).toHaveLength(12)
    const messages = await poll()
    expect(messages).toHaveLength(4)
    expect(messages[3]?.summary).toContain('also fired for 5 other queues')
    expect(await poll()).toEqual([])
  }, 60_000)

  it('announces the others again if the summary was never sent', async () => {
    const { poll, sweep, events } = await setUp(10)
    for (const queue of queues.values()) queue.waiting = 1
    for (const queue of queues.values()) queue.emit('waiting', START - 60 * MINUTE)
    for (let index = 0; index < 5; index += 1) await poll()
    mailWorks = false
    expect(await poll()).toEqual([])
    const carrier = (await events()).find((event) =>
      Boolean((event.context as { alsoFiredFor?: number }).alsoFiredFor)
    )
    expect(carrier?.context).toMatchObject({ alsoFiredFor: 6 })
    // The queue that carried the message recovers before the mail provider does.
    const recovered = queues.get(carrier?.queueName ?? '')
    if (recovered) recovered.waiting = 0
    await poll()
    mailWorks = true
    setSystemTime(START + 60 * MINUTE)
    await sweep()
    expect(sent).toHaveLength(3)
    const messages = await poll()
    expect(messages).toHaveLength(4)
    expect(messages[3]?.summary).toContain('also fired for 2 other queues')
  }, 60_000)

  it('gets to every stalled queue although one poll may not read all their events', async () => {
    const { poll, events } = await setUp(450)
    for (const queue of queues.values()) queue.waiting = 1
    for (const queue of queues.values()) queue.emit('waiting', START - 60 * MINUTE)
    for (let index = 0; index < 5; index += 1) await poll()
    await poll()
    expect(open(await events())).toHaveLength(200)
    await poll()
    await poll()
    expect(open(await events())).toHaveLength(450)
  }, 90_000)

  it('does not compare with another Redis after the connection was changed', async () => {
    const { rule } = await setUp(1)
    const threshold = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      queueName: 'queue-000',
      name: 'Failures',
      type: 'failure_threshold',
      config: { count: 10, windowMinutes: 5 },
    })
    const [queue] = queues.values()
    if (!queue) throw new Error('No queue')
    const { __alertMonitorTestUtils } = await import('./alert-monitor')
    const pollAt = async (minute: number) => {
      setSystemTime(START + minute * MINUTE)
      await __alertMonitorTestUtils.processConnection(connectionId, [rule, threshold])
    }
    await pollAt(0)
    // A poll that began before the change writes its checkpoint after it.
    const counts = queue.getJobCounts
    queue.getJobCounts = async () => {
      const before = await counts()
      await redisConnectionRepository.update(connectionId, ORG, { url: 'redis://other:6379/0' })
      await alertCheckCursorRepository.deleteByConnection(connectionId)
      return before
    }
    await pollAt(1)
    queue.getJobCounts = counts
    expect(await alertCheckCursorRepository.findByConnection(connectionId)).toHaveLength(1)
    queue.kept.failed = 5_000
    await pollAt(2)
    await pollAt(3)
    expect(await alertEventRepository.findByRule(threshold.id, { offset: 0, limit: 5 })).toEqual([])
    // A new password is still the same Redis.
    await redisConnectionRepository.update(connectionId, ORG, { url: 'redis://:x@other:6379/0' })
    queue.kept.failed += 10
    await pollAt(4)
    expect(
      await alertEventRepository.findByRule(threshold.id, { offset: 0, limit: 5 })
    ).toHaveLength(1)
  }, 60_000)

  it('keeps retries with the delivery sweep, and brings the incident to new channels', async () => {
    const { rule, poll, events } = await setUp(1)
    const [queue] = queues.values()
    if (!queue) throw new Error('No queue')
    queue.waiting = 1
    queue.emit('waiting', START - 60 * MINUTE)
    for (let index = 0; index < 5; index += 1) await poll()
    mailWorks = false
    await poll()
    const statements = countCalls()
    await poll()
    expect(statements()).toMatchObject({ upsert: 0, findActiveFiring: 0 })
    mailWorks = true
    const { rule: edited } = await alertRuleRepository.updateIfCurrent(
      rule.id,
      ORG,
      { notificationChannels: [{ type: 'email', target: 'b@example.test' }] },
      rule,
      { resolveActive: false }
    )
    if (!edited) throw new Error('The rule was not updated')
    await poll([edited])
    const [event] = await events()
    const deliveries = await alertDeliveryRepository.listByEvent(event?.id ?? '')
    expect(deliveries.map(({ target }) => target)).toEqual(['a@example.test', 'b@example.test'])
  }, 60_000)
})

/** How often the statements of an eventful poll run from now on. */
function countCalls() {
  const calls = { upsert: 0, patchSnapshot: 0, findRule: 0, findActiveFiring: 0 }
  const watch = <T extends object>(target: T, method: keyof T, name: keyof typeof calls) => {
    const real = target[method] as (...args: unknown[]) => unknown
    target[method] = ((...args: unknown[]) => {
      calls[name] += 1
      return real.apply(target, args)
    }) as T[keyof T]
    return () => {
      target[method] = real as T[keyof T]
    }
  }
  const restore = [
    watch(alertCheckCursorRepository, 'upsert', 'upsert'),
    watch(alertCheckCursorRepository, 'patchSnapshot', 'patchSnapshot'),
    watch(alertRuleRepository, 'findById', 'findRule'),
    watch(alertEventRepository, 'findActiveFiring', 'findActiveFiring'),
  ]
  return () => {
    for (const undo of restore) undo()
    return calls
  }
}
