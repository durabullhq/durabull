import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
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
import { env } from '@durabull/env'
import { __alertMonitorTestUtils } from '../alert-monitor'
import { processAlertDeliveries } from '../alert-notifier'
import {
  finalizePendingAlertRuleDeletion,
  syncLinearIssuesForResolvedEvents,
} from '../alert-resolution'
import { sanitizeDeliveryProviderMetadata } from '../alert-webhook-channels'
import { sendPagerDutyTest } from './alerts'
import { buildPagerDutyTrigger, pagerDutyDedupKey } from './event'

const ORG_ID = 'pagerduty-org'
const ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6'
const OTHER_KEY = 'ffffffffffffffffffffffffffff9999'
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

    it('closes the incident under the old key when the key was replaced between attempts', async () => {
      shortTimeouts()
      script = [acceptThenHang]
      const destination = await createDestination()
      const { event } = await fire(destination)
      await deliver(event)
      await alertDestinationRepository.update(destination.id, ORG_ID, { signingSecret: OTHER_KEY })
      await makeDue(event)
      await deliver(event)

      expect(openIncidents).toEqual(new Set([`us:${OTHER_KEY}:durabull-${event.id}`]))
      await resolve(event)
      expect(openIncidents.size).toBe(0)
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

  describe('after a release without PagerDuty support', () => {
    it('closes incidents that release marked as cleaned up', async () => {
      const { event } = await fire(await createDestination())
      await deliver(event)
      await alertEventRepository.resolve(event.id, ORG_ID)
      await (await getDb())
        .update(alertEvent)
        .set({ linearResolutionSyncPending: false, linearResolutionRetryAt: null })
        .where(eq(alertEvent.id, event.id))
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
      expect(await alertDeliveryRepository.requeueUnknownPagerDutyDeliveries()).toBe(1)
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
      expect(metadata.encryptedSigningSecret).toBe(destination.encryptedSigningSecret)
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
      const accept: Reply = (_event, take) => {
        take()
        return accepted()
      }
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
