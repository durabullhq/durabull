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
  alertDestinationRepository,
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
import * as entitlementsModule from '../billing/entitlements'
import * as webhookModule from './alert-webhook-client'
import * as redisModule from './redis'
import { SimulatedQueue } from './simulated-queue'

const realRedis = { ...redisModule }
const realEmail = { ...emailModule }
const realEntitlements = { ...entitlementsModule }
const realWebhooks = { ...webhookModule }
const ORG = 'alert-many-queues-org'
const MINUTE = 60_000
const START = Date.parse('2026-03-02T08:00:20.000Z')

const mutableEnv = env as { DATABASE_URL?: string; DURABULL_REDIS_URL_ENCRYPTION_KEY?: string }
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''
let connectionId = ''
let sent: Array<{ to: string; queueName: string; summary: string }> = []
let mailWorks = true
let mailConfigured = true
const DEAD = 'gone@example.test'
/** Addresses with a problem of their own. */
let dead = new Set([DEAD])
let queues = new Map<string, SimulatedQueue>()

async function setUp(
  count: number,
  settings: Partial<Pick<AlertRule, 'type' | 'config' | 'notificationChannels'>> = {}
) {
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
    ...settings,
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
      isEmailConfigured: () => mailConfigured,
      sendAlertNotificationEmail: async (mail: (typeof sent)[number]) => {
        if (!mailWorks || dead.has(mail.to)) throw new Error('Mail provider is unavailable')
        sent.push(mail)
      },
    }))
  })
  afterEach(() => {
    setSystemTime()
    mailWorks = true
    mailConfigured = true
    dead = new Set([DEAD])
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

  describe('while one of two channels is broken', () => {
    const email = (target: string) => ({ type: 'email', target })
    const failures = (count: number) => ({
      type: 'failure_threshold' as const,
      config: { count, windowMinutes: 60 },
      notificationChannels: [email('a@example.test'), email(DEAD)],
    })
    const fail = (name: string, count = 20) => queues.get(name)?.finish('failed', Date.now(), count)
    const names = () => [...queues.keys()]
    const edit = async (
      rule: AlertRule,
      data: Parameters<typeof alertRuleRepository.update>[2]
    ) => {
      const { rule: edited } = await alertRuleRepository.updateIfCurrent(rule.id, ORG, data, rule, {
        resolveActive: false,
      })
      if (!edited) throw new Error('The rule was not updated')
      return edited
    }
    const snooze = async (rule: AlertRule) => {
      await alertRuleRepository.setMutedUntil(rule.id, ORG, new Date(Date.now() + MINUTE))
      const woken = await alertRuleRepository.setMutedUntil(rule.id, ORG, null)
      if (!woken) throw new Error('The rule was not updated')
      return woken
    }
    const changes = {
      threshold: (rule: AlertRule) => edit(rule, { config: { count: 11, windowMinutes: 60 } }),
      snooze,
    }

    it.each([
      [3, 'threshold'],
      [4, 'threshold'],
      [6, 'threshold'],
      [4, 'snooze'],
      [6, 'snooze'],
    ] as const)(
      'announces a new incident beside %i old ones after a change of the %s',
      async (old, change) => {
        const { rule, poll, events } = await setUp(old + 1, failures(10))
        const newest = names()[old] ?? ''
        await poll()
        for (const name of names().slice(0, old)) fail(name)
        expect(await poll()).toHaveLength(Math.min(old, 4))
        const before = new Map((await events()).map(({ id, summary }) => [id, summary]))

        setSystemTime(Date.now() + 1_000)
        const changed = await changes[change](rule)
        // The old ones are asked first, as they are on a poll that finds them all due.
        await poll([changed])
        fail(newest)
        const statements = countCalls()
        const messages: typeof sent = []
        for (let index = 0; index < 10; index += 1) messages.push(...(await poll([changed])))
        expect(messages.map(({ to, queueName }) => [to, queueName])).toEqual([
          ['a@example.test', newest],
        ])
        // The new incident, and nothing for the old ones.
        expect(statements()).toMatchObject({ upsert: 1, findActiveFiring: 1 })
        for (const { id, summary } of await events()) {
          expect(summary).toBe(before.get(id) ?? summary)
        }
      },
      60_000
    )

    it('brings open incidents to a new channel in handfuls, and new incidents to all', async () => {
      const { rule, poll } = await setUp(8, failures(10))
      await poll()
      for (const name of names().slice(0, 7)) fail(name)
      await poll()
      const changed = await edit(rule, {
        notificationChannels: [...failures(10).notificationChannels, email('c@example.test')],
      })
      fail(names()[7] ?? '')
      const messages: typeof sent = []
      for (let index = 0; index < 5; index += 1) {
        const polled = await poll([changed])
        for (const to of ['a@example.test', 'c@example.test']) {
          expect(polled.filter((mail) => mail.to === to).length).toBeLessThanOrEqual(4)
        }
        messages.push(...polled)
      }
      const told = (to: string) => messages.filter((mail) => mail.to === to)
      expect(told('a@example.test').map(({ queueName }) => queueName)).toEqual([names()[7]])
      for (const name of names()) {
        expect(
          told('c@example.test').filter(
            (mail) => mail.queueName === name || mail.summary.includes(name)
          ).length
        ).toBeGreaterThanOrEqual(1)
      }
      expect(told('c@example.test')).toHaveLength(5)
    }, 60_000)

    it('reaches everybody on a repaired channel although the first queue recovered', async () => {
      const { rule, poll, events } = await setUp(6, {
        ...failures(10),
        notificationChannels: [email(DEAD)],
      })
      await poll()
      for (const name of names()) fail(name)
      mailConfigured = false
      expect(await poll()).toEqual([])
      mailConfigured = true
      const carrier = (await events()).find((event) =>
        Boolean((event.context as { alsoFiredFor?: number }).alsoFiredFor)
      )
      await alertEventRepository.resolve(carrier?.id ?? '', ORG, 'manual', null)
      const changed = await edit(rule, { notificationChannels: [email('b@example.test')] })
      const messages: typeof sent = []
      for (let index = 0; index < 5; index += 1) {
        for (const name of names()) if (name !== carrier?.queueName) fail(name, 1)
        messages.push(...(await poll([changed])))
      }
      for (const name of names().filter((name) => name !== carrier?.queueName)) {
        expect(
          messages.filter((mail) => mail.queueName === name || mail.summary.includes(name))
        ).toHaveLength(1)
      }
    }, 60_000)
  })

  describe('gives the others another chance when the shared message will never be sent', () => {
    const summary = async (channels: AlertRule['notificationChannels']) => {
      const simulation = await setUp(10, { notificationChannels: channels })
      for (const queue of queues.values()) queue.waiting = 1
      for (const queue of queues.values()) queue.emit('waiting', START - 60 * MINUTE)
      for (let index = 0; index < 5; index += 1) await simulation.poll()
      mailWorks = false
      expect(await simulation.poll()).toEqual([])
      const carrier = (await simulation.events()).find((event) =>
        Boolean((event.context as { alsoFiredFor?: number }).alsoFiredFor)
      )
      if (!carrier) throw new Error('No incident carries the message')
      const covered = async () =>
        (await simulation.events()).filter(
          (event) => (event.context as { announcedWith?: string }).announcedWith === carrier.id
        ).length
      expect(await covered()).toBe(6)
      const resolve = () => alertEventRepository.resolve(carrier.id, ORG, 'manual', null)
      return { ...simulation, carrier, covered, resolve }
    }
    const mail = [{ type: 'email', target: 'a@example.test' }]
    const destination = (type: 'email' | 'slack') =>
      alertDestinationRepository.create({
        organizationId: ORG,
        name: `${type} ${randomUUID()}`,
        type,
        config:
          type === 'email'
            ? { target: 'a@example.test' }
            : { teamId: 'T1', channelId: 'C1', channelName: 'alerts' },
      })
    /** Retries come due, and the sweep looks at them. */
    const sweepLater = async (sweep: () => Promise<unknown>, minutes = 60) => {
      setSystemTime(Date.now() + minutes * MINUTE)
      await sweep()
    }

    it.each([
      ['before its retry is due', 0],
      ['after its retry was due', 60],
    ])(
      'the incident is resolved and cleaned up %s, before the sweep',
      async (_, minutes) => {
        const { poll, carrier, covered, resolve } = await summary(mail)
        const resolved = await resolve()
        if (!resolved) throw new Error('Not resolved')
        setSystemTime(Date.now() + minutes * MINUTE)
        const { syncLinearIssuesForResolvedEvents } = await import('./alert-resolution')
        await syncLinearIssuesForResolvedEvents([resolved])
        expect(await covered()).toBe(0)
        const recovered = queues.get(carrier.queueName)
        if (recovered) recovered.waiting = 0
        mailWorks = true
        const messages = await poll()
        expect(messages).toHaveLength(4)
        expect(messages[3]?.summary).toContain('also fired for 2 other queues')
        expect(await poll()).toEqual([])
      },
      60_000
    )

    it('the incident is resolved and the sweep comes first', async () => {
      const { sweep, covered, resolve } = await summary(mail)
      await resolve()
      await sweepLater(sweep)
      expect(await covered()).toBe(0)
    }, 60_000)

    it('the channel refuses for good', async () => {
      const { poll, sweep, covered } = await summary(mail)
      mailConfigured = false
      await sweepLater(sweep)
      expect(await covered()).toBe(0)
      // Every incident is tried once at most, a handful per poll, and then there is peace.
      for (let index = 0; index < 4; index += 1) await poll()
      const statements = countCalls()
      await poll()
      expect(statements()).toMatchObject({ upsert: 0 })
    }, 60_000)

    it('the destination is deleted', async () => {
      const { id } = await destination('email')
      const { sweep, covered } = await summary([{ type: 'destination', destinationId: id }])
      await alertDestinationRepository.delete(id, ORG)
      await sweepLater(sweep)
      expect(await covered()).toBe(0)
    }, 60_000)

    it('the destination is disabled until the incident is resolved', async () => {
      const { id } = await destination('email')
      const { sweep, covered, resolve } = await summary([
        { type: 'destination', destinationId: id },
      ])
      await alertDestinationRepository.update(id, ORG, { enabled: false })
      await sweepLater(sweep)
      // It is sent when the destination is enabled again, so nobody else has to.
      expect(await covered()).toBe(6)
      await resolve()
      await sweepLater(sweep, 120)
      expect(await covered()).toBe(0)
    }, 60_000)

    it.each([
      ['the plan does not include the channel', { hasFeature: async () => false }],
      [
        'the destination is above the limit of the plan',
        { isResourceSuspended: async (kind: string) => kind === 'alert_destination' },
      ],
    ])(
      '%s',
      async (_, plan) => {
        const { id } = await destination('slack')
        const { sweep, covered } = await summary([{ type: 'destination', destinationId: id }])
        mock.module('../billing/entitlements', () => ({ ...realEntitlements, ...plan }))
        try {
          await sweepLater(sweep)
        } finally {
          mock.module('../billing/entitlements', () => realEntitlements)
        }
        expect(await covered()).toBe(0)
      },
      60_000
    )

    it('a webhook was tried for too long', async () => {
      mock.module('./alert-webhook-client', () => ({
        ...realWebhooks,
        deliverWebhookOrThrow: async () => {
          throw new realWebhooks.WebhookDeliveryError('Unavailable', { retryable: true })
        },
      }))
      try {
        const { sweep, covered } = await summary([
          { type: 'webhook', url: 'https://hooks.example.test/alerts' },
        ])
        await sweepLater(sweep)
        expect(await covered()).toBe(6)
        await sweepLater(sweep, 30 * 24 * 60)
        expect(await covered()).toBe(0)
      } finally {
        mock.module('./alert-webhook-client', () => realWebhooks)
      }
    }, 60_000)

    it('but not while one channel has delivered it', async () => {
      const { sweep, covered, resolve } = await summary([...mail, { type: 'email', target: DEAD }])
      mailWorks = true
      await sweepLater(sweep)
      await resolve()
      await sweepLater(sweep, 120)
      expect(await covered()).toBe(6)
    }, 60_000)
  })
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
