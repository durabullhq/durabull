import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AlertDelivery,
  type AlertDestination,
  type AlertEvent,
  type AlertRule,
  alertDelivery,
  alertDeliveryRepository,
  alertDestination,
  alertDestinationRepository,
  alertEvent,
  alertEventRepository,
  alertRule,
  alertRuleRepository,
  closeDb,
  eq,
  getDb,
  organization,
  type RedisConnection,
  redisConnectionRepository,
} from '@durabull/dal'
import * as emailModule from '@durabull/email'
import { env } from '@durabull/env'
import { AnnouncementLimit } from '../alert-announcements'
import { __alertMonitorTestUtils } from '../alert-monitor'
import { processAlertDeliveries } from '../alert-notifier'
import {
  finalizePendingAlertRuleDeletion,
  syncLinearIssuesForResolvedEvents,
} from '../alert-resolution'
import { sanitizeDeliveryProviderMetadata } from '../alert-webhook-channels'
import { __settledFailedJobsTestUtils } from '../settled-failed-jobs'
import { sendPagerDutyTest } from './alerts'
import { buildPagerDutyTrigger, pagerDutyDedupKey } from './event'
import { summaryReason } from './pages'

const ORG_ID = 'pagerduty-org'
const realEmail = { ...emailModule }
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
const OTHER_KEY = 'ffffffffffffffffffffffffffff9999'
const THIRD_KEY = 'eeeeeeeeeeeeeeeeeeeeeeeeeeee7777'
const HOSTS: Record<string, 'us' | 'eu'> = {
  'https://events.pagerduty.com/v2/enqueue': 'us',
  'https://events.eu.pagerduty.com/v2/enqueue': 'eu',
}

const mutableEnv = env as {
  APP_BASE_URL?: string
  DATABASE_URL?: string
  DURABULL_SECRET_ENCRYPTION_KEY?: string
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const originalEnv = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
const originalDatabaseUrl = process.env.DATABASE_URL
const realFetch = globalThis.fetch
const realTimeout = AbortSignal.timeout.bind(AbortSignal)

interface ReceivedEvent {
  region: string | null
  routing_key: string
  event_action: 'trigger' | 'resolve'
  dedup_key: string
  payload?: { summary: string; severity: string; custom_details: Record<string, unknown> }
}

/**
 * A local PagerDuty: keeps one open incident per key and dedup key, like the real one, and
 * answers from `script` first.
 */
const received: ReceivedEvent[] = []
const openIncidents = new Set<string>()
let opened = 0
type Reply = (event: ReceivedEvent, accept: () => void) => Response | Promise<Response>
let script: Reply[] = []

const accepted = () =>
  Response.json({ status: 'success', message: 'Event processed' }, { status: 202 })

const reply =
  (status: number, body: unknown = {}, headers: Record<string, string> = {}): Reply =>
  () =>
    Response.json(body, { status, headers })

const accept: Reply = (_event, take) => {
  take()
  return accepted()
}

/** PagerDuty takes the event, but the answer never arrives. */
const acceptThenHang: Reply = async (_event, accept) => {
  accept()
  await new Promise((resolve) => setTimeout(resolve, 400))
  return accepted()
}

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const event = {
      ...((await request.json()) as ReceivedEvent),
      region: request.headers.get('x-test-region'),
    }
    received.push(event)
    const incident = `${event.region}:${event.routing_key}:${event.dedup_key}`
    const accept = () => {
      if (event.event_action === 'resolve') openIncidents.delete(incident)
      else if (!openIncidents.has(incident)) {
        openIncidents.add(incident)
        opened += 1
      }
    }
    const next = script.shift()
    if (next) return next(event, accept)
    accept()
    return accepted()
  },
})

let pgliteDir = ''
let connection: RedisConnection
let logged = ''

async function createDestination(
  overrides: { signingSecret?: string; config?: { region: 'us' | 'eu' }; name?: string } = {}
): Promise<AlertDestination> {
  return alertDestinationRepository.create({
    organizationId: ORG_ID,
    name: 'On-call',
    type: 'pagerduty',
    signingSecret: KEY,
    config: { region: 'us' },
    ...overrides,
  })
}

async function fire(
  destination: AlertDestination,
  overrides: Partial<Parameters<typeof alertEventRepository.create>[0]> = {}
): Promise<{ rule: AlertRule; event: AlertEvent }> {
  const rule = await alertRuleRepository.create({
    organizationId: ORG_ID,
    connectionId: connection.id,
    queueName: 'emails',
    name: 'Too many failures',
    type: 'failure_threshold',
    config: { count: 5, windowMinutes: 5 },
    notificationChannels: [{ type: 'destination', destinationId: destination.id }],
    cooldownMinutes: 30,
  })
  const event = await alertEventRepository.create({
    alertRuleId: rule.id,
    organizationId: ORG_ID,
    connectionId: connection.id,
    queueName: 'emails',
    type: 'failure_threshold',
    status: 'firing',
    summary: '7 jobs failed in emails within 5 minutes',
    context: { failedCount: 7 },
    firedAt: new Date(),
    ...overrides,
  })
  await alertDeliveryRepository.enqueueMany([
    {
      alertEventId: event.id,
      organizationId: ORG_ID,
      channelType: 'destination',
      target: `destination:${destination.id}`,
      providerMetadata: { type: 'destination', destinationId: destination.id },
    },
  ])
  return { rule, event }
}

const deliver = (event: AlertEvent) =>
  processAlertDeliveries(event, connection, 'Too many failures')

async function deliveryOf(event: AlertEvent): Promise<AlertDelivery> {
  const [delivery] = await alertDeliveryRepository.listByEvent(event.id)
  if (!delivery) throw new Error('No delivery')
  return delivery
}

const stateOf = async (event: AlertEvent) =>
  (await deliveryOf(event)).providerMetadata as Record<string, unknown>

async function makeDue(event: AlertEvent): Promise<void> {
  const db = await getDb()
  await db
    .update(alertDelivery)
    .set({ nextRetryAt: new Date(0) })
    .where(eq(alertDelivery.alertEventId, event.id))
  await db
    .update(alertEvent)
    .set({ linearResolutionRetryAt: new Date(0) })
    .where(eq(alertEvent.id, event.id))
}

async function readEvent(event: AlertEvent): Promise<AlertEvent> {
  const current = await alertEventRepository.findById(event.id, ORG_ID)
  if (!current) throw new Error('No event')
  return current
}

async function resolve(event: AlertEvent): Promise<{ failedEventIds: string[] }> {
  const resolved = await alertEventRepository.resolve(event.id, ORG_ID)
  if (!resolved) throw new Error('Not firing')
  return syncLinearIssuesForResolvedEvents([resolved])
}

/** Returns the summaries of the mails that went out. */
function mockMail(works: () => boolean): string[] {
  const mailed: string[] = []
  mock.module('@durabull/email', () => ({
    ...realEmail,
    isEmailConfigured: () => true,
    sendAlertNotificationEmail: async ({ summary }: { summary: string }) => {
      if (!works()) throw new Error('Mail provider is unavailable')
      mailed.push(summary)
    },
  }))
  return mailed
}

const shortTimeouts = () => spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(100))

const actions = () => received.map((event) => event.event_action)

describe('PagerDuty alerts', () => {
  beforeAll(() => {
    // Only the two official addresses lead to the fake; anything else fails the test.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const region = HOSTS[String(input)]
      if (!region) throw new Error(`Unexpected request to ${String(input)}`)
      return realFetch(server.url, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), 'x-test-region': region },
      })
    }) as typeof fetch
  })

  afterAll(async () => {
    globalThis.fetch = realFetch
    await server.stop(true)
  })

  beforeEach(async () => {
    received.length = 0
    openIncidents.clear()
    opened = 0
    script = []
    logged = ''
    for (const method of ['log', 'warn', 'error'] as const) {
      spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged += `${Bun.inspect(args)}\n`
      })
    }
    pgliteDir = await mkdtemp(join(tmpdir(), 'durabull-pagerduty-'))
    process.env.DURABULL_PGLITE_DIR = pgliteDir
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.APP_BASE_URL = 'https://app.example.com'
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = ENCRYPTION_KEY
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = ENCRYPTION_KEY
    await closeDb()
    const now = new Date()
    await (await getDb())
      .insert(organization)
      .values({ id: ORG_ID, name: 'Acme', slug: 'acme', createdAt: now, updatedAt: now })
    connection = await redisConnectionRepository.create({
      organizationId: ORG_ID,
      name: 'Production Redis',
      url: 'redis://:hunter2@localhost:6379/0',
      environment: 'production',
      isDefault: true,
    })
  })

  afterEach(async () => {
    // Whatever happened, no secret may reach the logs.
    expect(logged).not.toContain(KEY)
    expect(logged).not.toContain(OTHER_KEY)
    for (const method of ['log', 'warn', 'error'] as const) spyOn(console, method).mockRestore()
    spyOn(AbortSignal, 'timeout').mockRestore()
    await closeDb()
    Object.assign(mutableEnv, {
      APP_BASE_URL: originalEnv.APP_BASE_URL,
      DATABASE_URL: originalEnv.DATABASE_URL,
      DURABULL_SECRET_ENCRYPTION_KEY: originalEnv.DURABULL_SECRET_ENCRYPTION_KEY,
      DURABULL_REDIS_URL_ENCRYPTION_KEY: originalEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY,
    })
    if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    else delete process.env.DURABULL_PGLITE_DIR
    if (originalDatabaseUrl) process.env.DATABASE_URL = originalDatabaseUrl
    await rm(pgliteDir, { recursive: true, force: true })
  })

  describe('opening an incident', () => {
    it('sends one trigger with the details of the alert', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)

      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({
        region: 'us',
        routing_key: KEY,
        event_action: 'trigger',
        dedup_key: `durabull-${event.id}`,
        client: 'Durabull',
        payload: {
          summary: '[Production Redis] 7 jobs failed in emails within 5 minutes',
          source: 'Production Redis',
          severity: 'error',
          component: 'emails',
          class: 'failure_threshold',
          custom_details: { rule: 'Too many failures', queue: 'emails', failedCount: 7 },
        },
      })
      expect(JSON.stringify(received[0])).toContain('https://app.example.com/acme/')
      const delivery = await deliveryOf(event)
      expect(delivery).toMatchObject({
        status: 'delivered',
        externalIdentifier: `durabull-${event.id}`,
        providerMetadata: {
          resolvedType: 'pagerduty',
          destinationName: 'On-call',
          httpStatus: 202,
        },
      })
    })

    it('never sends half an emoji when a name is cut', () => {
      const connectionName = `${'x'.repeat(98)}😀 and more`
      const body = JSON.stringify(
        buildPagerDutyTrigger({
          event: {
            id: 'event',
            connectionId: 'connection',
            alertRuleId: 'rule',
            type: 'queue_stalled',
            queueName: `${'q'.repeat(253)}😀😀`,
            summary: 'stalled',
            context: {},
            firedAt: new Date(),
          } as unknown as AlertEvent,
          ruleName: 'Rule',
          connectionName,
          organizationSlug: 'acme',
        })
      )
      expect(body).toContain('x'.repeat(98))
      expect(body).not.toMatch(/\\ud[89a-f]/i)
    })

    it('uses the EU host for EU destinations, also to resolve', async () => {
      const { event } = await fire(await createDestination({ config: { region: 'eu' } }))
      await deliver(event)
      await resolve(event)
      expect(received.map((item) => item.region)).toEqual(['eu', 'eu'])
      expect(openIncidents.size).toBe(0)
    })

    it('shows a rejected key and does not retry it', async () => {
      script = [
        reply(400, {
          status: 'invalid event',
          message: 'Event object is invalid',
          errors: [`Invalid routing key ${KEY}`],
        }),
      ]
      const { event } = await fire(await createDestination())
      await deliver(event)

      const delivery = await deliveryOf(event)
      expect(delivery).toMatchObject({ status: 'failed', nextRetryAt: null })
      expect(delivery.lastError).toContain('HTTP 400')
      expect(delivery.lastError).toContain('Invalid routing key [integration key]')
      expect(delivery.lastError).not.toContain(KEY)
      await deliver(event)
      expect(received).toHaveLength(1)

      // Nothing was opened, so there is nothing to close either.
      expect(await resolve(event)).toEqual({ failedEventIds: [] })
      expect(actions()).toEqual(['trigger'])
    })

    it.each([
      [undefined, 2 * 60_000],
      ['600', 10 * 60_000],
      ['999999', 60 * 60_000],
    ])('backs off after 429 (Retry-After %s)', async (retryAfter, expectedMs) => {
      script = [reply(429, {}, retryAfter ? { 'retry-after': retryAfter } : {})]
      const { event } = await fire(await createDestination())
      const before = Date.now()
      await deliver(event)

      const delivery = await deliveryOf(event)
      const waitMs = (delivery.nextRetryAt?.getTime() ?? 0) - before
      expect(delivery.status).toBe('failed')
      expect(waitMs).toBeGreaterThanOrEqual(expectedMs)
      expect(waitMs).toBeLessThan(expectedMs + 30_000)
    })

    it('retries after HTTP 500 with the same dedup key', async () => {
      script = [reply(500)]
      const { event } = await fire(await createDestination())
      await deliver(event)
      expect((await deliveryOf(event)).nextRetryAt).toBeInstanceOf(Date)
      await makeDue(event)
      await deliver(event)

      expect(new Set(received.map((item) => item.dedup_key)).size).toBe(1)
      expect((await deliveryOf(event)).status).toBe('delivered')
      expect(opened).toBe(1)
    })

    it('opens one incident when the answer to the first attempt got lost', async () => {
      shortTimeouts()
      script = [acceptThenHang]
      const { event } = await fire(await createDestination())
      await deliver(event)
      expect((await deliveryOf(event)).lastError).toContain('did not answer')
      await makeDue(event)
      await deliver(event)

      expect(actions()).toEqual(['trigger', 'trigger'])
      expect(opened).toBe(1)
    })

    it('sends nothing twice when the same alert is processed again', async () => {
      const { event } = await fire(await createDestination())
      await Promise.all([deliver(event), deliver(event)])
      await deliver(event)
      expect(received).toHaveLength(1)
    })

    it('gives up after seven days', async () => {
      const { event } = await fire(await createDestination())
      await (await getDb())
        .update(alertDelivery)
        .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
        .where(eq(alertDelivery.alertEventId, event.id))
      await deliver(event)
      expect(received).toHaveLength(0)
      expect(await deliveryOf(event)).toMatchObject({ status: 'failed', nextRetryAt: null })
    })

    it('pages under a new key or region even while the old one keeps failing', async () => {
      shortTimeouts()
      const destination = await createDestination()
      const { event } = await fire(destination)
      const change = async (signingSecret: string, region: 'us' | 'eu') => {
        await alertDestinationRepository.update(destination.id, ORG_ID, {
          signingSecret,
          config: { region },
        })
        await makeDue(event)
        await deliver(event)
      }
      script = [acceptThenHang]
      await deliver(event)
      // US answers nothing useful any more; EU works after one more unclear answer.
      script = [acceptThenHang]
      await change(KEY, 'eu')
      script = [acceptThenHang]
      await change(OTHER_KEY, 'eu')
      await change(THIRD_KEY, 'us')

      expect(actions()).toEqual(['trigger', 'trigger', 'trigger', 'trigger'])
      expect((await deliveryOf(event)).status).toBe('delivered')
      expect(openIncidents.size).toBe(4)
      const shown = JSON.stringify(sanitizeDeliveryProviderMetadata(await stateOf(event)))
      for (const key of [KEY, OTHER_KEY, THIRD_KEY]) {
        expect(JSON.stringify(await stateOf(event))).not.toContain(key)
      }
      expect(shown).not.toContain('v1')
      expect(shown).not.toContain('"key"')

      // One of the four cannot be closed yet; the others must not wait or be sent again for it.
      script = [reply(503)]
      expect(await resolve(event)).toEqual({ failedEventIds: [event.id] })
      expect(openIncidents.size).toBe(1)
      await makeDue(event)
      await syncLinearIssuesForResolvedEvents([event])
      expect(openIncidents.size).toBe(0)
      expect(received.filter((item) => item.event_action === 'resolve')).toHaveLength(5)
      expect(await stateOf(event)).toMatchObject({ pagerDutyState: 'resolved' })
      expect((await stateOf(event)).encryptedSigningSecret).toBeUndefined()
    })

    it('does not claim an incident for a new key that was rejected', async () => {
      script = [reply(503)]
      const destination = await createDestination()
      const { event } = await fire(destination)
      await deliver(event)
      await alertDestinationRepository.update(destination.id, ORG_ID, { signingSecret: OTHER_KEY })
      await makeDue(event)
      script = [reply(400)]
      await deliver(event)
      await resolve(event)
      // Only the first key may have an incident.
      expect(received.filter((item) => item.event_action === 'resolve')).toEqual([
        expect.objectContaining({ routing_key: KEY }),
      ])
      expect((await stateOf(event)).pagerDutyState).toBe('resolved')
    })

    it.each([
      ['the same key', KEY, 429],
      ['the same key', KEY, 400],
      ['another key', OTHER_KEY, 429],
      ['another key', OTHER_KEY, 400],
      ['another key', OTHER_KEY, 202],
      ['another key', OTHER_KEY, 503],
    ])('keeps what a manual retry with %s opened when the slow first attempt ends', async (_name, key, status) => {
      const destination = await createDestination()
      const { event } = await fire(destination)
      const first = Promise.withResolvers<void>()
      script = [
        async (_event, accept) => {
          await first.promise
          if (status === 202 || status === 503) accept()
          return Response.json({}, { status })
        },
      ]
      const slow = deliver(event)
      while (received.length === 0) await Bun.sleep(5)
      await alertDestinationRepository.update(destination.id, ORG_ID, { signingSecret: key })
      const { id } = await deliveryOf(event)
      await alertDeliveryRepository.resetForRetry(id, event.id)
      await processAlertDeliveries(event, connection, 'Rule', { deliveryId: id })
      expect((await deliveryOf(event)).status).toBe('delivered')
      first.resolve()
      await slow

      expect((await deliveryOf(event)).status).toBe('delivered')
      expect(openIncidents.has(`us:${key}:${pagerDutyDedupKey(event.id)}`)).toBe(true)
      await resolve(event)
      expect(openIncidents.size).toBe(0)
      expect((await stateOf(event)).pagerDutyState).toBe('resolved')
    })

    it('closes an incident whose slow trigger arrived after the alert was resolved', async () => {
      const { event } = await fire(await createDestination())
      const first = Promise.withResolvers<void>()
      script = [
        async (_event, accept) => {
          await first.promise
          accept()
          return accepted()
        },
      ]
      const slow = deliver(event)
      while (received.length === 0) await Bun.sleep(5)
      const { id } = await deliveryOf(event)
      await alertDeliveryRepository.resetForRetry(id, event.id)
      await resolve(event)
      first.resolve()
      await slow
      expect(openIncidents.size).toBe(1)
      await syncLinearIssuesForResolvedEvents([event])
      expect(openIncidents.size).toBe(0)
    })

    it('works again after a manual retry on day 8, including its own retries', async () => {
      const destination = await createDestination()
      const { event } = await fire(destination)
      script = [reply(400)]
      await deliver(event)
      const db = await getDb()
      await db
        .update(alertDelivery)
        .set({ createdAt: new Date(Date.now() - 8 * 24 * 60 * 60_000) })
        .where(eq(alertDelivery.alertEventId, event.id))
      const { id } = await deliveryOf(event)
      await alertDeliveryRepository.resetForRetry(id, event.id)
      script = [reply(503)]
      await processAlertDeliveries(event, connection, 'Rule', { deliveryId: id })
      expect((await deliveryOf(event)).nextRetryAt).toBeInstanceOf(Date)
      await makeDue(event)
      await deliver(event)
      expect((await deliveryOf(event)).status).toBe('delivered')
    })

    it('honours a Retry-After date', async () => {
      const at = new Date(Date.now() + 10 * 60_000)
      script = [reply(429, {}, { 'retry-after': at.toUTCString() })]
      const { event } = await fire(await createDestination())
      await deliver(event)
      const wait = ((await deliveryOf(event)).nextRetryAt?.getTime() ?? 0) - at.getTime()
      expect(Math.abs(wait)).toBeLessThan(5_000)
    })
  })

  describe('failed-job rules', () => {
    const DAY = 24 * 60 * 60_000
    type Job = { id: string; finishedOn: number }

    async function setUp(
      channels: Array<Record<string, unknown>>,
      options: { config?: Record<string, unknown>; createdAt?: Date } = {}
    ) {
      let rule = await alertRuleRepository.create({
        organizationId: ORG_ID,
        connectionId: connection.id,
        queueName: null,
        name: 'Failed jobs',
        type: 'job_failed',
        config: options.config ?? {},
        notificationChannels: channels,
        cooldownMinutes: 30,
      })
      const db = await getDb()
      const createdAt = options.createdAt ?? new Date(Date.now() - DAY)
      await db.update(alertRule).set({ createdAt }).where(eq(alertRule.id, rule.id))
      await db.update(alertDestination).set({ createdAt })
      rule = (await alertRuleRepository.findById(rule.id, ORG_ID)) ?? rule
      const queueOf = (jobs: Job[]) => ({
        getRanges: async (_types: string[], start: number, end: number) =>
          jobs.slice(start, end + 1).map((job) => job.id),
        getJob: async (id: string) => ({
          ...jobs.find((job) => job.id === id),
          failedReason: 'secret card 4111',
        }),
      })
      return {
        rule,
        scan: async (queues: Record<string, Job[]>) => {
          const pages = __alertMonitorTestUtils.createPagerDutyPages()
          await Promise.all(
            Object.entries(queues).map(([name, jobs]) =>
              __alertMonitorTestUtils.scanFailedJobsAndMaybeAlert(
                rule,
                queueOf(jobs) as never,
                connection,
                name,
                undefined,
                pages
              )
            )
          )
          await __alertMonitorTestUtils.finishPagerDutyPages(pages, connection)
        },
        rows: async () => {
          const events = await db
            .select()
            .from(alertEvent)
            .where(eq(alertEvent.alertRuleId, rule.id))
          const deliveries = await db.select().from(alertDelivery)
          return { events, deliveries }
        },
      }
    }

    const jobs = (count: number, ageMs = 0, prefix = 'job') =>
      Array.from({ length: count }, (_, index) => ({
        id: `${prefix}-${index}`,
        finishedOn: Date.now() - ageMs - index,
      }))
    const to = (destination: AlertDestination, extra = {}) => ({
      type: 'destination',
      destinationId: destination.id,
      ...extra,
    })
    const triggers = () => received.filter((item) => item.event_action === 'trigger')
    const resolveAll = async (events: AlertEvent[]) => {
      const resolved = await alertEventRepository.resolveMany(
        events.map((event) => event.id),
        ORG_ID
      )
      await syncLinearIssuesForResolvedEvents(resolved)
    }

    it('does not page for jobs that failed before the rule existed, and says why', async () => {
      const destination = await createDestination()
      const { scan, rows } = await setUp([to(destination)])
      await scan({ emails: [...jobs(2), ...jobs(98, 20 * DAY, 'old')] })

      expect(triggers()).toHaveLength(2)
      const { events, deliveries } = await rows()
      // The alerts themselves are recorded as before.
      expect(events).toHaveLength(100)
      const leftOut = deliveries.filter((row) => row.status !== 'delivered')
      expect(leftOut).toHaveLength(98)
      for (const row of leftOut) {
        expect(row).toMatchObject({
          status: 'failed',
          nextRetryAt: null,
          lastError: expect.stringContaining('failed before this alert rule was created'),
          providerMetadata: { pagerDutyState: 'left_out', destinationName: 'On-call' },
        })
      }
      expect(events.filter((event) => event.notificationSentAt)).toHaveLength(2)
      await resolveAll(events)
      expect(openIncidents.size).toBe(0)
      expect(received.filter((item) => item.event_action === 'resolve')).toHaveLength(2)
    })

    it('does not page for jobs that failed before the destination was added', async () => {
      const destination = await createDestination()
      const { scan, rows } = await setUp([
        to(destination, { addedAt: new Date(Date.now() - 60_000).toISOString() }),
      ])
      await scan({ emails: [...jobs(1), ...jobs(3, 60 * 60_000, 'earlier')] })
      expect(triggers()).toHaveLength(1)
      const errors = (await rows()).deliveries.flatMap((row) => row.lastError ?? [])
      expect(errors).toHaveLength(3)
      expect(errors[0]).toContain('before PagerDuty was added to this rule')
    })

    it('lets someone page for a left-out job by hand', async () => {
      const destination = await createDestination()
      const { scan, rows } = await setUp([to(destination)])
      await scan({ emails: jobs(1, 20 * DAY) })
      expect(received).toHaveLength(0)
      const { events, deliveries } = await rows()
      const [event, delivery] = [events[0], deliveries[0]]
      if (!event || !delivery) throw new Error('missing')
      await alertDeliveryRepository.resetForRetry(delivery.id, event.id)
      await processAlertDeliveries(event, connection, 'Rule', { deliveryId: delivery.id })
      expect((await deliveryOf(event)).status).toBe('delivered')
      await resolve(event)
      expect(openIncidents.size).toBe(0)
    })

    it('bounds the pages of a poll across all queues and counts the rest honestly', async () => {
      const destination = await createDestination()
      const { scan, rows } = await setUp([to(destination)])
      await scan({ emails: jobs(40), billing: jobs(22, 0, 'bill'), reports: jobs(10, 0, 'rep') })

      expect(triggers()).toHaveLength(6)
      const summary = triggers().at(-1)
      expect(summary?.payload?.summary).toBe('[Production Redis] 67 more jobs failed in 3 queues')
      expect(summary?.payload?.custom_details).toMatchObject({ failed_jobs: 67 })
      expect(JSON.stringify(received)).not.toContain('4111')
      const { events, deliveries } = await rows()
      expect(events).toHaveLength(72)
      expect(deliveries.filter((row) => row.status === 'delivered')).toHaveLength(6)
      const covered = deliveries.filter((row) => row.status === 'failed')
      expect(covered).toHaveLength(66)
      expect(covered[0]?.lastError).toContain('one summary page for 67 failed jobs')

      // The same jobs do not page again, also not in a new process.
      __settledFailedJobsTestUtils.scans.clear()
      await scan({ emails: jobs(40), billing: jobs(22, 0, 'bill'), reports: jobs(10, 0, 'rep') })
      expect(triggers()).toHaveLength(6)
    })

    it('says "at least" when the scan stopped at its limit', async () => {
      const { scan } = await setUp([to(await createDestination())], {
        config: { maxIssuesPerPoll: 10 },
      })
      await scan({ emails: jobs(50) })
      expect(triggers().at(-1)?.payload?.summary).toBe(
        '[Production Redis] At least 5 more jobs failed in emails'
      )
    })

    it('pages normally for six jobs instead of summarising one', async () => {
      const { scan } = await setUp([to(await createDestination())])
      await scan({ emails: jobs(6) })
      expect(triggers()).toHaveLength(6)
      expect(triggers().at(-1)?.payload?.summary).toContain('Job job-5 failed in emails')
    })

    it('counts each PagerDuty destination on its own and leaves other channels alone', async () => {
      const [a, b] = [await createDestination(), await createDestination({ name: 'Second' })]
      const { scan, rows } = await setUp([
        to(a),
        to(b, { addedAt: new Date(Date.now() + 1000).toISOString() }),
        { type: 'linear', target: 'org-default' },
      ])
      await scan({ emails: [...jobs(10), ...jobs(10, 20 * DAY, 'old')] })
      const { deliveries } = await rows()
      expect(deliveries.filter((row) => row.channelType === 'linear')).toHaveLength(20)
      expect(triggers()).toHaveLength(6)
      expect(
        deliveries.filter((row) => row.lastError?.includes('was added to this rule'))
      ).toHaveLength(10 + 10)
    })

    it('closes the summary only when every job in it is resolved', async () => {
      const { scan, rows } = await setUp([to(await createDestination())])
      await scan({ emails: jobs(9) })
      const { events, deliveries } = await rows()
      const byId = new Map(events.map((event) => [event.id, event]))
      const carrier = deliveries.find(
        (row) => (row.providerMetadata as Record<string, unknown>).pagerDutySummary
      )
      const covered = deliveries.filter((row) => row.status === 'failed')
      const eventsOf = (rows: AlertDelivery[]) =>
        rows.flatMap((row) => byId.get(row.alertEventId) ?? [])
      if (!carrier) throw new Error('no summary')
      const summaryIncident = `us:${KEY}:${pagerDutyDedupKey(carrier.alertEventId)}`

      await resolveAll(eventsOf([carrier]))
      await resolveAll(eventsOf(covered.slice(0, 2)))
      expect(openIncidents.has(summaryIncident)).toBe(true)
      // The hourly and retention clean-ups must not lose it either.
      await (await getDb())
        .update(alertEvent)
        .set({ firedAt: new Date(Date.now() - 100 * DAY) })
        .where(eq(alertEvent.id, carrier.alertEventId))
      await alertEventRepository.deleteOlderThan(90)
      script = [reply(503)]
      const last = eventsOf(covered.slice(2))
      await resolveAll(last)
      expect(openIncidents.has(summaryIncident)).toBe(true)
      for (const event of last) {
        await makeDue(event)
        await syncLinearIssuesForResolvedEvents([event])
      }
      expect(openIncidents.has(summaryIncident)).toBe(false)
    })

    it('still sends the summary when its first job is resolved before it went out', async () => {
      const { scan, rows } = await setUp([to(await createDestination())])
      script = [...Array(5).fill(accept), acceptThenHang]
      shortTimeouts()
      await scan({ emails: jobs(9) })
      const { events, deliveries } = await rows()
      const carrier = deliveries.find(
        (row) => (row.providerMetadata as Record<string, unknown>).pagerDutySummary
      )
      const event = events.find((item) => item.id === carrier?.alertEventId)
      if (!event) throw new Error('no summary')
      await makeDue(event)
      await resolve(event)
      // The unclear first summary is closed, and a new one for the other three is waiting.
      await __alertMonitorTestUtils.processDueAlertDeliveries()
      expect(triggers()).toHaveLength(7)
      expect(triggers().at(-1)?.payload?.summary).toBe(
        '[Production Redis] 3 more jobs failed in emails'
      )
      expect(openIncidents.size).toBe(6)
      await resolveAll((await rows()).events)
      for (const item of events) {
        await makeDue(item)
      }
      expect(openIncidents.size).toBe(0)
    })

    it('hands on a summary that PagerDuty rejected, and says where it is now', async () => {
      const destination = await createDestination()
      const { scan, rows } = await setUp([to(destination)])
      script = [...Array(5).fill(accept), reply(400)]
      await scan({ emails: jobs(12) })
      const { events, deliveries } = await rows()
      const metadata = (row: AlertDelivery) => row.providerMetadata as Record<string, unknown>
      const carrier = deliveries.find((row) => metadata(row).pagerDutySummary)
      expect(carrier).toMatchObject({ status: 'failed', nextRetryAt: null })
      expect(triggers()).toHaveLength(6)
      expect(openIncidents.size).toBe(5)
      // Someone pages for one of the others by hand. Its row must keep its own story.
      const byHand = deliveries.find((row) => metadata(row).pagerDutySummaryEventId)
      if (!byHand) throw new Error('Nothing was left out')
      script = [reply(400)]
      await alertDeliveryRepository.resetForRetry(byHand.id, byHand.alertEventId)
      await __alertMonitorTestUtils.processDueAlertDeliveries()

      await resolveAll(events.filter((event) => event.id === carrier?.alertEventId))
      await __alertMonitorTestUtils.processDueAlertDeliveries()
      expect(triggers()).toHaveLength(8)
      expect(triggers().at(-1)?.payload?.summary).toContain('5 more jobs failed')
      expect(openIncidents.size).toBe(6)

      const after = await rows()
      const next = after.deliveries.find((row) => metadata(row).pagerDutySummary)
      const nextEvent = after.events.find((event) => event.id === next?.alertEventId)
      const leftOut = after.deliveries.filter((row) => metadata(row).pagerDutyState === 'left_out')
      expect(leftOut).toHaveLength(4)
      for (const row of leftOut) {
        expect(row.lastError).toContain('one summary page for 5 failed jobs')
        expect(row.lastError).toContain(`listed under the alert "${nextEvent?.summary}"`)
      }
      expect(after.deliveries.find((row) => row.id === byHand.id)?.lastError).not.toContain(
        'Not paged'
      )
      await resolveAll(after.events)
      expect(openIncidents.size).toBe(0)
    })

    it.each([
      ['Job 7 failed in emails: HTTP 503.', 'Job 7 failed in emails: HTTP 503'],
      ['Job 7 failed in emails: no answer...', 'Job 7 failed in emails: no answer'],
      ['Job 7 failed in emails', 'Job 7 failed in emails'],
      [`${'x'.repeat(98)}. more`, 'x'.repeat(98)],
    ])('names the alert with the page without doubling its full stop: %s', (summary, name) => {
      expect(summaryReason({ count: 7, atLeast: false }, { summary })).toEndWith(
        `That page is listed under the alert "${name}".`
      )
    })

    it('pages for a summary lost in a crash although another channel was served since', async () => {
      let mailWorks = false
      const mailed = mockMail(() => mailWorks)
      try {
        const { scan, rows } = await setUp([
          to(await createDestination()),
          { type: 'email', target: 'a@example.test' },
        ])
        const write = alertDeliveryRepository.writePagerDutyDeliveries
        // The process ends before the summary is stored.
        alertDeliveryRepository.writePagerDutyDeliveries = async (list) => {
          if (list.length > 1) throw new Error('Process ended')
          return write(list)
        }
        const failed = { emails: jobs(12) }
        try {
          await scan(failed)
        } finally {
          alertDeliveryRepository.writePagerDutyDeliveries = write
        }
        expect(triggers()).toHaveLength(5)

        mailWorks = true
        await (await getDb())
          .update(alertDelivery)
          .set({ nextRetryAt: new Date(0) })
          .where(eq(alertDelivery.channelType, 'email'))
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        expect(mailed).toHaveLength(12)

        await scan(failed)
        await scan(failed)
        const { deliveries } = await rows()
        expect(deliveries.filter((row) => row.channelType === 'destination')).toHaveLength(12)
        // The seven that are left: five pages and one for the last two.
        expect(triggers()).toHaveLength(11)
        expect(mailed).toHaveLength(12)
      } finally {
        mock.module('@durabull/email', () => realEmail)
      }
    })

    it('does not wait for a PagerDuty destination that was added, removed or deleted', async () => {
      const destination = await createDestination()
      const { rule } = await setUp([])
      const later = new Date(Date.now() + 60_000).toISOString()
      const channels = {
        none: [],
        'added later': [to(destination, { addedAt: later })],
        deleted: [{ type: 'destination', destinationId: crypto.randomUUID() }],
        due: [to(destination)],
      }
      const sent: Record<string, boolean> = {}
      mockMail(() => true)
      for (const [name, notificationChannels] of Object.entries(channels)) {
        await alertRuleRepository.update(rule.id, ORG_ID, { notificationChannels })
        const event = await alertEventRepository.create({
          alertRuleId: rule.id,
          organizationId: ORG_ID,
          connectionId: connection.id,
          queueName: 'emails',
          type: 'job_failed',
          status: 'firing',
          summary: name,
          context: {},
          firedAt: new Date(),
        })
        await alertDeliveryRepository.enqueueMany([
          {
            alertEventId: event.id,
            organizationId: ORG_ID,
            channelType: 'email',
            target: 'a@example.test',
          },
        ])
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        expect(await deliveryOf(event)).toMatchObject({ status: 'delivered' })
        sent[name] = (await readEvent(event)).notificationSentAt !== null
      }
      mock.module('@durabull/email', () => realEmail)
      expect(sent).toEqual({ none: true, 'added later': true, deleted: true, due: false })
    })

    it('bounds pages an older release refused, too', async () => {
      const destination = await createDestination()
      const { rule, rows } = await setUp([to(destination)])
      for (const job of [...jobs(9), ...jobs(3, 20 * DAY, 'old')]) {
        const event = await alertEventRepository.create({
          alertRuleId: rule.id,
          organizationId: ORG_ID,
          connectionId: connection.id,
          queueName: 'emails',
          type: 'job_failed',
          status: 'firing',
          summary: 'Job failed',
          context: { jobId: job.id },
          dedupeKey: job.id,
          firedAt: new Date(job.finishedOn),
        })
        await alertDeliveryRepository.enqueueMany([
          {
            alertEventId: event.id,
            organizationId: ORG_ID,
            channelType: 'destination',
            target: `destination:${destination.id}`,
            providerMetadata: { type: 'destination', destinationId: destination.id },
          },
        ])
      }
      await (await getDb()).update(alertDelivery).set({
        status: 'failed',
        lastError: 'Destination "On-call" has an unknown type: pagerduty',
      })
      __alertMonitorTestUtils.allowPagerDutyRecovery()
      await __alertMonitorTestUtils.runCleanup()
      await __alertMonitorTestUtils.processDueAlertDeliveries()
      expect(triggers()).toHaveLength(6)
      expect(triggers().some((item) => item.payload?.summary.includes('4 more jobs'))).toBe(true)
      expect(
        (await rows()).deliveries.filter((row) => row.lastError?.includes('unknown type'))
      ).toHaveLength(3)
    })
  })

  describe('closing an incident', () => {
    it('sends resolve with the same key, once', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      expect(await resolve(event)).toEqual({ failedEventIds: [] })

      expect(received[1]).toMatchObject({
        routing_key: KEY,
        event_action: 'resolve',
        dedup_key: received[0]?.dedup_key,
      })
      const metadata = await stateOf(event)
      expect(metadata.pagerDutyState).toBe('resolved')
      // The key is only kept for as long as it is needed.
      expect(metadata.encryptedSigningSecret).toBeUndefined()
      expect((await readEvent(event)).linearResolutionSyncPending).toBe(false)

      expect(await alertDeliveryRepository.rearmPagerDutyResolutions()).toBe(0)
      await syncLinearIssuesForResolvedEvents([await readEvent(event)])
      expect(received).toHaveLength(2)
    })

    it('closes an incident whose trigger never got an answer', async () => {
      shortTimeouts()
      script = [acceptThenHang]
      const { event } = await fire(await createDestination())
      await deliver(event)
      expect(openIncidents.size).toBe(1)
      await makeDue(event)
      await resolve(event)
      expect(openIncidents.size).toBe(0)
      await deliver(event)
      expect(actions()).toEqual(['trigger', 'resolve'])
    })

    it('uses the key and region the incident was opened with', async () => {
      const destination = await createDestination()
      const { event } = await fire(destination)
      await deliver(event)
      await alertDestinationRepository.update(destination.id, ORG_ID, {
        signingSecret: OTHER_KEY,
        config: { region: 'eu' },
      })
      await resolve(event)
      expect(received[1]).toMatchObject({ region: 'us', routing_key: KEY })
      expect(openIncidents.size).toBe(0)
    })

    it('works after the destination was disabled or deleted', async () => {
      const destination = await createDestination()
      const { event } = await fire(destination)
      await deliver(event)
      const db = await getDb()
      await db
        .update(alertDestination)
        .set({ enabled: false })
        .where(eq(alertDestination.id, destination.id))
      await alertDestinationRepository.delete(destination.id, ORG_ID)
      await resolve(event)
      expect(openIncidents.size).toBe(0)
    })

    it.each([
      { enabled: false },
      { queueName: 'other' },
    ])('closes it when the rule is changed: %o', async (change) => {
      const { rule, event } = await fire(await createDestination())
      await deliver(event)
      const { resolvedEvents } = await alertRuleRepository.updateIfCurrent(
        rule.id,
        ORG_ID,
        change,
        rule,
        { resolveActive: true }
      )
      await syncLinearIssuesForResolvedEvents(resolvedEvents)
      expect(openIncidents.size).toBe(0)
    })

    it('keeps a deleted rule until its incident is closed', async () => {
      const { rule, event } = await fire(await createDestination())
      await deliver(event)
      const now = new Date(Date.now() - 1000)
      await alertRuleRepository.updateIfCurrent(
        rule.id,
        ORG_ID,
        { enabled: false, deletionRequestedAt: now, deletionRetryAt: now },
        rule,
        { resolveActive: true }
      )
      script = [reply(503)]
      const claim = async () => {
        const token = crypto.randomUUID()
        await (await getDb()).update(alertRule).set({ deletionRetryAt: new Date(0) })
        await alertRuleRepository.claimDeletionRequested(1, token)
        return token
      }
      expect(await finalizePendingAlertRuleDeletion(rule, await claim())).toBe(false)
      expect(openIncidents.size).toBe(1)

      await makeDue(event)
      expect(await finalizePendingAlertRuleDeletion(rule, await claim())).toBe(true)
      expect(openIncidents.size).toBe(0)
      expect(await alertEventRepository.findById(event.id, ORG_ID)).toBeNull()
    })

    it('retries after 429 and 500 without losing the incident', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      script = [reply(429), reply(500)]
      const before = Date.now()
      expect(await resolve(event)).toEqual({ failedEventIds: [event.id] })
      const waiting = await readEvent(event)
      expect(waiting.linearResolutionSyncPending).toBe(true)
      expect(waiting.linearResolutionRetryAt?.getTime()).toBeGreaterThanOrEqual(before + 120_000)

      await makeDue(event)
      await syncLinearIssuesForResolvedEvents([event])
      expect(openIncidents.size).toBe(1)
      await makeDue(event)
      await syncLinearIssuesForResolvedEvents([event])
      expect(openIncidents.size).toBe(0)
      expect((await stateOf(event)).pagerDutyState).toBe('resolved')
    })

    it('shows an incident that could not be closed instead of retrying forever', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      script = [reply(400, { message: 'Event object is invalid' })]
      expect(await resolve(event)).toEqual({ failedEventIds: [] })
      expect(await stateOf(event)).toMatchObject({
        pagerDutyState: 'resolve_failed',
        pagerDutyResolveError: expect.stringContaining('HTTP 400'),
      })
      expect(await alertDeliveryRepository.rearmPagerDutyResolutions()).toBe(0)
    })

    it('says so when the last attempt fails too', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      await alertEventRepository.resolve(event.id, ORG_ID)
      await (await getDb())
        .update(alertEvent)
        .set({ linearResolutionAttempts: 99 })
        .where(eq(alertEvent.id, event.id))
      script = [reply(500)]
      await syncLinearIssuesForResolvedEvents([event])
      expect((await stateOf(event)).pagerDutyState).toBe('resolve_failed')
      expect((await readEvent(event)).linearResolutionSyncPending).toBe(false)
    })

    it('waits for the longest rate limit when several incidents fail to close', async () => {
      const [a, b] = [await createDestination(), await createDestination({ name: 'Second' })]
      const { event } = await fire(a)
      await alertDeliveryRepository.enqueueMany([
        {
          alertEventId: event.id,
          organizationId: ORG_ID,
          channelType: 'destination',
          target: `destination:${b.id}`,
          providerMetadata: { type: 'destination', destinationId: b.id },
        },
      ])
      await deliver(event)
      script = [reply(429, {}, { 'retry-after': '600' }), reply(500)]
      const before = Date.now()
      await resolve(event)
      const retryAt = (await readEvent(event)).linearResolutionRetryAt?.getTime() ?? 0
      expect(retryAt).toBeGreaterThanOrEqual(before + 600_000)
    })

    it('keeps retrying PagerDuty when Linear is gone for good', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      await alertDeliveryRepository.enqueueMany([
        { alertEventId: event.id, organizationId: ORG_ID, channelType: 'linear', target: 'team' },
      ])
      await (await getDb())
        .update(alertDelivery)
        .set({ status: 'delivered', externalId: 'issue-1' })
        .where(eq(alertDelivery.channelType, 'linear'))
      script = [reply(500)]
      expect(await resolve(event)).toEqual({ failedEventIds: [event.id] })
      await makeDue(event)
      await syncLinearIssuesForResolvedEvents([event])
      expect(openIncidents.size).toBe(0)
    })

    it('does not close a newer incident of the same rule', async () => {
      const destination = await createDestination()
      const first = await fire(destination)
      const second = await fire(destination)
      await deliver(first.event)
      await deliver(second.event)
      await resolve(first.event)
      expect(openIncidents).toEqual(new Set([`us:${KEY}:${pagerDutyDedupKey(second.event.id)}`]))
    })
  })

  describe('one message for many queues', () => {
    /** `gone` fails for good, `down` is tried again. */
    let mail: 'up' | 'down' | 'gone' = 'up'
    let mailed: string[] = []
    const byMail = { type: 'email', target: 'a@example.test' }
    beforeEach(() => {
      mail = 'up'
      mailed = []
      mock.module('@durabull/email', () => ({
        ...realEmail,
        isEmailConfigured: () => mail !== 'gone',
        sendAlertNotificationEmail: async ({ queueName }: { queueName: string }) => {
          if (mail === 'down') throw new Error('Mail provider is unavailable')
          mailed.push(queueName)
        },
      }))
    })
    afterEach(() => {
      mock.module('@durabull/email', () => realEmail)
    })

    /** Six queues fire at once: three get their own page, the fourth also stands for the rest. */
    async function fireSix(otherChannels: Array<Record<string, unknown>> = []) {
      const destination = await createDestination()
      const rule = await alertRuleRepository.create({
        organizationId: ORG_ID,
        connectionId: connection.id,
        queueName: null,
        name: 'Stalled',
        type: 'queue_stalled',
        config: { stalledMinutes: 5 },
        notificationChannels: [
          { type: 'destination', destinationId: destination.id },
          ...otherChannels,
        ],
        cooldownMinutes: 30,
      })
      const limit = new AnnouncementLimit()
      const events: AlertEvent[] = []
      for (let index = 0; index < 6; index += 1) {
        const event = await alertEventRepository.create({
          alertRuleId: rule.id,
          organizationId: ORG_ID,
          connectionId: connection.id,
          queueName: `queue-${index}`,
          type: 'queue_stalled',
          status: 'firing',
          summary: `queue-${index} is stalled`,
          context: { waiting: 7 },
          firedAt: new Date(Date.now() - 60_000 + index),
        })
        events.push(event)
        limit.admit(rule, event)
      }
      await limit.sendSummaries(connection, async () => {})
      const [carrier, ...covered] = events.slice(3) as [AlertEvent, AlertEvent, AlertEvent]
      return { rule, carrier, covered }
    }
    const isOpen = (event: AlertEvent) =>
      openIncidents.has(`us:${KEY}:${pagerDutyDedupKey(event.id)}`)
    /** What the background sweep does with resolved alerts, without waiting for retry times. */
    const cleanUp = async () => {
      await (await getDb()).update(alertEvent).set({ linearResolutionRetryAt: new Date(0) })
      await syncLinearIssuesForResolvedEvents(
        await alertEventRepository.findPendingLinearResolutionSync(50)
      )
    }

    it('says how it closes, and stays open until the last queue has recovered', async () => {
      const { carrier, covered } = await fireSix()
      expect(received).toHaveLength(1)
      const text = received[0]?.payload?.summary
      expect(text).toContain('also fired for 2 other queues: queue-4, queue-5.')
      expect(text).toContain('stays open until all of them recover')
      expect(text).not.toContain('only about')

      await resolve(carrier)
      expect(isOpen(carrier)).toBe(true)
      await resolve(covered[0] as AlertEvent)
      expect(isOpen(carrier)).toBe(true)
      expect(actions()).toEqual(['trigger'])
      await resolve(covered[1] as AlertEvent)
      expect(isOpen(carrier)).toBe(false)
      expect(actions()).toEqual(['trigger', 'resolve'])
    })

    it('closes with its own queue if that one recovers last', async () => {
      const { carrier, covered } = await fireSix()
      for (const event of covered) await resolve(event)
      expect(isOpen(carrier)).toBe(true)
      await resolve(carrier)
      expect(actions()).toEqual(['trigger', 'resolve'])
    })

    it('closes at once when the others are announced again', async () => {
      script = [acceptThenHang]
      shortTimeouts()
      const { carrier, covered } = await fireSix()
      expect(isOpen(carrier)).toBe(true)
      await resolve(carrier)
      expect(isOpen(carrier)).toBe(false)
      for (const event of covered) {
        const current = await readEvent(event)
        expect(current.notificationSentAt).toBeNull()
        expect(current.context).not.toHaveProperty('announcedWith')
      }
    })

    it('closes when the others are announced again later', async () => {
      script = [acceptThenHang]
      shortTimeouts()
      const { carrier } = await fireSix([byMail])
      // The mail is still being sent when the queue recovers.
      const claimedAt = new Date()
      const db = await getDb()
      const mail = (await alertDeliveryRepository.listByEvent(carrier.id)).find(
        (row) => row.channelType === 'email'
      )
      if (!mail) throw new Error('No mail')
      await db
        .update(alertDelivery)
        .set({ status: 'claimed', claimedAt })
        .where(eq(alertDelivery.id, mail.id))
      await resolve(carrier)
      expect(isOpen(carrier)).toBe(true)
      await alertDeliveryRepository.markFailed(mail.id, {
        error: 'No such address',
        retryable: false,
        expectedClaimedAt: claimedAt,
      })
      await cleanUp()
      expect(isOpen(carrier)).toBe(false)
    })

    it('closes when the rule is disabled or deleted', async () => {
      const { rule, carrier } = await fireSix()
      await resolve(carrier)
      expect(isOpen(carrier)).toBe(true)
      const now = new Date()
      await alertRuleRepository.updateIfCurrent(
        rule.id,
        ORG_ID,
        { enabled: false, deletionRequestedAt: now, deletionRetryAt: now },
        rule,
        { resolveActive: true }
      )
      const remove = async () => {
        const token = crypto.randomUUID()
        const db = await getDb()
        await db.update(alertRule).set({ deletionRetryAt: new Date(0) })
        await db.update(alertEvent).set({ linearResolutionRetryAt: new Date(0) })
        await alertRuleRepository.claimDeletionRequested(1, token)
        return finalizePendingAlertRuleDeletion(rule, token)
      }
      // Both of the others try to close it, and fail.
      script = [reply(503), reply(503)]
      expect(await remove()).toBe(false)
      expect(isOpen(carrier)).toBe(true)
      expect(await remove()).toBe(true)
      expect(isOpen(carrier)).toBe(false)
    })

    it('closes after a crash between the last recovery and the request', async () => {
      const { carrier, covered } = await fireSix()
      await resolve(carrier)
      for (const event of covered) await alertEventRepository.resolve(event.id, ORG_ID)
      expect(isOpen(carrier)).toBe(true)
      await cleanUp()
      expect(isOpen(carrier)).toBe(false)
    })

    it('is repaired when a release without PagerDuty cleaned up after the last queue', async () => {
      const { carrier, covered } = await fireSix()
      const oldRelease = async (event: AlertEvent) => {
        await alertEventRepository.resolve(event.id, ORG_ID)
        await (await getDb())
          .update(alertEvent)
          .set({ linearResolutionSyncPending: false })
          .where(eq(alertEvent.id, event.id))
      }
      await oldRelease(carrier)
      await oldRelease(covered[0] as AlertEvent)
      __alertMonitorTestUtils.allowPagerDutyRecovery()
      await __alertMonitorTestUtils.runCleanup()
      await cleanUp()
      expect(isOpen(carrier)).toBe(true)
      await oldRelease(covered[1] as AlertEvent)
      await __alertMonitorTestUtils.runCleanup()
      await cleanUp()
      expect(isOpen(carrier)).toBe(false)
    })

    describe('while one of two channels is down', () => {
      const rowsOf = async (event: AlertEvent) =>
        Object.fromEntries(
          (await alertDeliveryRepository.listByEvent(event.id)).map((row) => [
            row.channelType === 'email' ? 'message' : 'page',
            row,
          ])
        )
      /** What the next poll does for open incidents that are not announced everywhere. */
      const announceMissing = async (rule: AlertRule, events: AlertEvent[]) => {
        for (const event of events) {
          await __alertMonitorTestUtils.processAlertEvaluation(
            rule,
            event.queueName,
            { triggered: true, summary: event.summary, context: {} },
            connection
          )
        }
      }

      it('keeps the shared page, and pages nobody twice, if the other channel was down', async () => {
        mail = 'down'
        const { rule, carrier, covered } = await fireSix([byMail])
        expect((await readEvent(covered[0] as AlertEvent)).notificationSentAt).not.toBeNull()
        await resolve(carrier)
        const [next, last] = covered as [AlertEvent, AlertEvent]
        for (const event of covered) {
          const { page, message } = await rowsOf(event)
          expect(message).toBeUndefined()
          expect(page?.lastError).toStartWith('Not paged on its own')
          expect(page?.status).toBe('failed')
          expect((await readEvent(event)).notificationSentAt).toBeNull()
        }
        mail = 'up'
        await announceMissing(rule, covered)
        await announceMissing(rule, covered)
        expect(mailed).toEqual(['queue-4', 'queue-5'])
        expect(actions()).toEqual(['trigger'])
        expect(isOpen(carrier)).toBe(true)
        await resolve(next)
        expect(isOpen(carrier)).toBe(true)
        await resolve(last)
        expect(isOpen(carrier)).toBe(false)
        expect(actions()).toEqual(['trigger', 'resolve'])
      })

      for (const named of [true, false]) {
        it(`does so too while the queue that carries the page still fails, its text ${named ? 'naming' : 'without'} the others`, async () => {
          mail = 'gone'
          const { rule, carrier, covered } = await fireSix([byMail])
          const { alsoFiredFor: _count, ...own } = carrier.context as Record<string, unknown>
          await (await getDb())
            .update(alertEvent)
            .set({ context: named ? { ...own, alsoFiredFor: 2 } : own })
            .where(eq(alertEvent.id, carrier.id))
          mail = 'up'
          await announceMissing(rule, covered)
          expect(mailed).toEqual(['queue-4', 'queue-5'])
          expect(isOpen(carrier)).toBe(true)
          await resolve(carrier)
          expect(isOpen(carrier)).toBe(true)
          for (const event of covered) await resolve(event)
          expect(actions()).toEqual(['trigger', 'resolve'])
        })
      }

      it('says that it stands for the others when it is sent again after they were released', async () => {
        mail = 'gone'
        const { carrier, covered } = await fireSix([byMail])
        expect((await readEvent(carrier)).summary).toBe('queue-3 is stalled')
        const { page } = await rowsOf(carrier)
        await (await getDb())
          .update(alertDelivery)
          .set({ status: 'failed', nextRetryAt: null })
          .where(eq(alertDelivery.id, page?.id ?? ''))
        await alertDeliveryRepository.resetForRetry(page?.id ?? '', carrier.id)
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        expect(actions()).toEqual(['trigger', 'trigger'])
        expect(received[1]?.payload?.summary).toBe(
          '[Production Redis] queue-3 is stalled. The rule also fired for other queues. This page stays open until all of them recover.'
        )
        await resolve(carrier)
        expect(isOpen(carrier)).toBe(true)
        for (const event of covered) await resolve(event)
        expect(openIncidents.size).toBe(0)
      })

      it('lets someone page for a covered queue by hand, and closes both', async () => {
        mail = 'down'
        const { carrier, covered } = await fireSix([byMail])
        await resolve(carrier)
        const [next, last] = covered as [AlertEvent, AlertEvent]
        const { page } = await rowsOf(next)
        await alertDeliveryRepository.resetForRetry(page?.id ?? '', next.id)
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        expect(isOpen(next)).toBe(true)
        await resolve(next)
        expect(isOpen(next)).toBe(false)
        expect(isOpen(carrier)).toBe(true)
        await resolve(last)
        expect(openIncidents.size).toBe(0)
      })

      it('pages for each of the others, once, if PagerDuty was down', async () => {
        script = [reply(429)]
        const { rule, carrier, covered } = await fireSix([byMail])
        expect(openIncidents.size).toBe(0)
        await resolve(carrier)
        for (const event of covered) {
          const { page, message } = await rowsOf(event)
          expect(page).toBeUndefined()
          expect(message?.status).toBe('delivered')
        }
        await announceMissing(rule, covered)
        await announceMissing(rule, covered)
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        expect(actions()).toEqual(['trigger', 'trigger', 'trigger'])
        expect(mailed).toEqual(['queue-3'])
        expect(isOpen(carrier)).toBe(false)
        for (const event of covered) expect(isOpen(event)).toBe(true)
        for (const event of covered) await resolve(event)
        expect(openIncidents.size).toBe(0)
      })

      it('promises nothing for the others when a rejected page is retried by hand', async () => {
        script = [reply(400)]
        const { rule, carrier, covered } = await fireSix([byMail])
        await announceMissing(rule, covered)
        const { page } = await rowsOf(carrier)
        await alertDeliveryRepository.resetForRetry(page?.id ?? '', carrier.id)
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        const text = received.at(-1)?.payload?.summary
        expect(received.at(-1)?.dedup_key).toBe(pagerDutyDedupKey(carrier.id))
        expect(text).not.toContain('stays open')
        expect(text).toContain('queue-3 is stalled')
        // Which is what happens: each closes on its own.
        await resolve(carrier)
        expect(isOpen(carrier)).toBe(false)
        for (const event of covered) expect(isOpen(event)).toBe(true)
      })

      it('nor when another PagerDuty destination has the shared page', async () => {
        script = [reply(400)]
        const second = await createDestination({ name: 'Second', signingSecret: OTHER_KEY })
        const { rule, carrier, covered } = await fireSix([
          { type: 'destination', destinationId: second.id },
        ])
        await announceMissing(rule, covered)
        const rejected = (await alertDeliveryRepository.listByEvent(carrier.id)).find(
          (row) => row.status === 'failed'
        )
        await alertDeliveryRepository.resetForRetry(rejected?.id ?? '', carrier.id)
        await __alertMonitorTestUtils.processDueAlertDeliveries()
        expect(received.at(-1)?.payload?.summary).not.toContain('stays open')
        expect(
          received.filter((item) => item.payload?.summary.includes('stays open'))
        ).toHaveLength(2)
        await resolve(carrier)
        // The shared page stands, the retried one does not outlive its queue.
        const open = [...openIncidents].filter((id) => id.endsWith(pagerDutyDedupKey(carrier.id)))
        expect(open).toHaveLength(1)
        for (const event of covered) await resolve(event)
        expect(openIncidents.size).toBe(0)
      })

      describe('and a third refuses for good', () => {
        const refusing = { type: 'destination', destinationId: crypto.randomUUID() }

        it('keeps a page sent before the others were released, and pages nobody twice', async () => {
          mail = 'down'
          const { rule, carrier, covered } = await fireSix([refusing, byMail])
          expect(received[0]?.payload?.summary).toContain('stays open until all of them recover')
          // The carrier speaks for itself again, because its mail is still being retried.
          expect((await readEvent(carrier)).context).toEqual({ waiting: 7 })
          expect((await readEvent(covered[0] as AlertEvent)).notificationSentAt).toBeNull()
          mail = 'up'
          await announceMissing(rule, covered)
          await makeDue(carrier)
          await __alertMonitorTestUtils.processDueAlertDeliveries()
          await announceMissing(rule, covered)
          expect([...mailed].sort()).toEqual(['queue-3', 'queue-4', 'queue-5'])
          expect(actions()).toEqual(['trigger'])
          await resolve(carrier)
          await resolve(covered[0] as AlertEvent)
          expect(isOpen(carrier)).toBe(true)
          await resolve(covered[1] as AlertEvent)
          expect(isOpen(carrier)).toBe(false)
          expect(actions()).toEqual(['trigger', 'resolve'])
        })

        it('keeps it while only the queue that carries it still fails', async () => {
          mail = 'down'
          const { carrier, covered } = await fireSix([refusing, byMail])
          for (const event of covered) await resolve(event)
          expect(isOpen(carrier)).toBe(true)
          await resolve(carrier)
          expect(isOpen(carrier)).toBe(false)
        })

        for (const [how, first] of [
          ['PagerDuty was down', reply(503)],
          ['the answer got lost', acceptThenHang],
        ] as const) {
          it(`pages for each queue on its own if ${how}`, async () => {
            script = [first]
            shortTimeouts()
            const { rule, carrier, covered } = await fireSix([refusing, byMail])
            await announceMissing(rule, covered)
            await makeDue(carrier)
            await __alertMonitorTestUtils.processDueAlertDeliveries()
            await announceMissing(rule, covered)
            const retried = received.at(-1)
            expect(retried?.dedup_key).toBe(pagerDutyDedupKey(carrier.id))
            expect(retried?.payload?.summary).toBe('[Production Redis] queue-3 is stalled')
            expect(actions()).toEqual(['trigger', 'trigger', 'trigger', 'trigger'])
            expect(opened).toBe(3)
            await resolve(carrier)
            expect(isOpen(carrier)).toBe(false)
            for (const event of covered) expect(isOpen(event)).toBe(true)
            for (const event of covered) await resolve(event)
            expect(openIncidents.size).toBe(0)
          })
        }
      })

      it('closes an unclear shared page once the others have their own', async () => {
        script = [acceptThenHang]
        shortTimeouts()
        const { rule, carrier, covered } = await fireSix([byMail])
        expect(isOpen(carrier)).toBe(true)
        await resolve(carrier)
        expect(isOpen(carrier)).toBe(false)
        await announceMissing(rule, covered)
        for (const event of covered) expect(isOpen(event)).toBe(true)
      })

      it('keeps the page open after a release without PagerDuty released the others', async () => {
        const { carrier, covered } = await fireSix([byMail])
        const db = await getDb()
        const { page } = await rowsOf(carrier)
        for (const event of covered) {
          await db.insert(alertDelivery).values({
            alertEventId: event.id,
            organizationId: ORG_ID,
            channelType: 'destination',
            target: page?.target ?? '',
            status: 'delivered',
            providerMetadata: { resolvedType: 'pagerduty', announcedWith: carrier.id },
          })
          await db.update(alertEvent).set({ context: {} }).where(eq(alertEvent.id, event.id))
        }
        await resolve(carrier)
        await resolve(covered[0] as AlertEvent)
        expect(isOpen(carrier)).toBe(true)
        await resolve(covered[1] as AlertEvent)
        expect(isOpen(carrier)).toBe(false)
      })
    })
  })

  describe('after a release without PagerDuty support', () => {
    it('closes incidents that release marked as cleaned up', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      await alertEventRepository.resolve(event.id, ORG_ID)
      await (await getDb())
        .update(alertEvent)
        .set({ linearResolutionSyncPending: false, linearResolutionRetryAt: null })
        .where(eq(alertEvent.id, event.id))
      __alertMonitorTestUtils.allowPagerDutyRecovery()
      await __alertMonitorTestUtils.runCleanup()
      expect(openIncidents.size).toBe(0)
    })

    it('sends pages it refused, but only for alerts that still fire', async () => {
      const destination = await createDestination()
      const [firing, resolved] = [await fire(destination), await fire(destination)]
      await alertEventRepository.resolve(resolved.event.id, ORG_ID)
      await (await getDb()).update(alertDelivery).set({
        status: 'failed',
        lastError: 'Destination "On-call" has an unknown type: pagerduty',
      })
      __alertMonitorTestUtils.allowPagerDutyRecovery()
      await __alertMonitorTestUtils.runCleanup()
      await deliver(firing.event)
      await deliver(resolved.event)
      expect(received.map((item) => item.dedup_key)).toEqual([pagerDutyDedupKey(firing.event.id)])
    })
  })

  describe('what leaves Durabull', () => {
    const build = (event: Partial<AlertEvent>, names = {}) =>
      buildPagerDutyTrigger({
        event: {
          id: 'event-1',
          connectionId: 'c1',
          alertRuleId: 'r1',
          queueName: 'emails',
          type: 'failure_threshold',
          summary: 'Failures',
          context: {},
          firedAt: new Date(),
          ...event,
        } as AlertEvent,
        ruleName: 'Rule',
        connectionName: 'Redis',
        organizationSlug: 'acme',
        ...names,
      })

    it('keeps the summary within the limit', () => {
      const { payload } = build({ summary: 'word '.repeat(600) })
      expect(payload.summary.length).toBeLessThanOrEqual(1024)
      expect(payload.summary.endsWith('…')).toBe(true)
    })

    it('leaves out failure reasons, texts and connection strings', () => {
      const body = JSON.stringify(
        build(
          {
            type: 'job_failed',
            summary: 'Job 42 failed in emails: card 4111 of jane@example.com declined',
            context: {
              jobId: '42',
              failedReason: 'card 4111 declined',
              data: { a: 1 },
              attempts: 3,
            },
          },
          { connectionName: 'redis://user:hunter2@cache.internal:6379' }
        )
      )
      expect(body).toContain('Job 42 failed in emails')
      expect(body).toContain('"attempts":3')
      expect(body).not.toContain('4111')
      expect(body).not.toContain('jane@example.com')
      expect(body).not.toContain('hunter2')
    })

    it.each([
      ['redis_health', 'critical'],
      ['queue_stalled', 'critical'],
      ['workers_missing', 'critical'],
      ['backlog', 'error'],
      ['schedule_missed', 'error'],
      ['failure_threshold', 'error'],
      ['failure_rate', 'error'],
      ['job_failed', 'error'],
      ['something_new', 'error'],
    ])('maps %s to %s', (type, severity) => {
      expect(build({ type: type as AlertEvent['type'] }).payload.severity).toBe(
        severity as 'critical'
      )
    })

    it('stores the key encrypted and keeps it out of API responses', async () => {
      const destination = await createDestination()
      const { event } = await fire(destination)
      await deliver(event)
      const metadata = await stateOf(event)
      expect(JSON.stringify([destination, metadata])).not.toContain(KEY)
      expect(metadata.encryptedSigningSecret).toMatchObject([
        { key: destination.encryptedSigningSecret, region: 'us' },
      ])
      expect(JSON.stringify(sanitizeDeliveryProviderMetadata(metadata))).not.toContain(
        String(destination.encryptedSigningSecret)
      )
    })
  })

  describe('test button', () => {
    const settingsUrl = 'https://app.example.com/acme/settings/destinations'

    it('opens a low-severity incident and closes it', async () => {
      const result = await sendPagerDutyTest(await createDestination(), settingsUrl)
      expect(result.httpStatus).toBe(202)
      expect(actions()).toEqual(['trigger', 'resolve'])
      expect(received[0]?.payload?.severity).toBe('info')
      expect(opened).toBe(1)
      expect(openIncidents.size).toBe(0)
    })

    it('closes it even when the answer to the trigger got lost', async () => {
      shortTimeouts()
      script = [acceptThenHang]
      await expect(sendPagerDutyTest(await createDestination(), settingsUrl)).rejects.toThrow(
        'did not answer'
      )
      expect(opened).toBe(1)
      expect(openIncidents.size).toBe(0)
    })

    it('tries again when closing fails, and says so when it keeps failing', async () => {
      script = [accept, reply(500)]
      await sendPagerDutyTest(await createDestination(), settingsUrl)
      expect(actions()).toEqual(['trigger', 'resolve', 'resolve'])
      expect(openIncidents.size).toBe(0)

      script = [accept, reply(500), reply(500), reply(500)]
      await expect(
        sendPagerDutyTest(await createDestination({ name: 'B' }), settingsUrl)
      ).rejects.toThrow('could not confirm that the test incident was closed')
    })

    it('stops at a rejected key', async () => {
      script = [reply(400)]
      await expect(sendPagerDutyTest(await createDestination(), settingsUrl)).rejects.toThrow(
        'HTTP 400'
      )
      expect(actions()).toEqual(['trigger'])
    })
  })
})
