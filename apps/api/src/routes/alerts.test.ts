import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  alertCheckCursorRepository,
  alertDeliveryRepository,
  alertDestinationRepository,
  alertEventRepository,
  alertRuleRepository,
  alertWebhookDestination,
  alertWebhookDestinationRepository,
  closeDb,
  eq,
  getDb,
  organization,
  redisConnection,
  redisDiscoveredQueue,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { Hono } from 'hono'
import * as alertResolutionModule from '../lib/alert-resolution'
import * as redisModule from '../lib/redis'

const realAlertResolutionModule = { ...alertResolutionModule }
const realRedisModule = { ...redisModule }

const TEST_ORG_ID = 'alert-routes-org'
const TEST_CONNECTION_ID = '55555555-5555-4555-8555-555555555555'

const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_SECRET_ENCRYPTION_KEY?: string
}

const originalDatabaseUrl = mutableEnv.DATABASE_URL
const originalSecretEncryptionKey = mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR

let tempPgliteDir = ''

async function seedBaseConnection() {
  const db = await getDb()
  const now = new Date()

  await db.insert(organization).values({
    id: TEST_ORG_ID,
    name: 'Alert Routes Org',
    slug: 'alert-routes-org',
    createdAt: now,
    updatedAt: now,
  })

  await db.insert(redisConnection).values({
    id: TEST_CONNECTION_ID,
    name: 'Primary Redis',
    url: 'redis://localhost:6379/0',
    environment: 'development',
    isDefault: true,
    organizationId: TEST_ORG_ID,
    createdAt: now,
    updatedAt: now,
  })
}

async function seedDiscoveredQueue(name: string) {
  const db = await getDb()
  const now = new Date()

  await db.insert(redisDiscoveredQueue).values({
    connectionId: TEST_CONNECTION_ID,
    name,
    state: 'confirmed',
    lastDiscoveredAt: now,
    createdAt: now,
    updatedAt: now,
  })
}

async function seedUser(id: string, name: string) {
  const db = await getDb()
  const now = new Date()
  await db.insert(user).values({
    id,
    name,
    email: `${id}@example.com`,
    createdAt: now,
    updatedAt: now,
  })
}

async function createAlertsRouteApp(
  options: {
    userId?: string
    userName?: string
    url?: string
    prefix?: string
    organizationId?: string
  } = {}
) {
  const { default: alertsRoutes } = await import('./alerts')

  return new Hono()
    .use('*', async (c, next) => {
      c.set('connectionId', TEST_CONNECTION_ID)
      c.set('connectionUrl', options.url ?? 'redis://localhost:6379/0')
      c.set('connectionName', 'Primary Redis')
      c.set('organizationId', options.organizationId ?? TEST_ORG_ID)
      if (options.prefix) c.set('connectionPrefix', options.prefix)
      c.set(
        'user',
        options.userId
          ? ({ id: options.userId, name: options.userName ?? 'Test User' } as never)
          : null
      )
      await next()
    })
    .route('/', alertsRoutes)
}

function jsonRequest(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }
}

describe('alerts routes', () => {
  beforeEach(async () => {
    tempPgliteDir = await mkdtemp(join(tmpdir(), 'durabull-alert-routes-'))
    process.env.DURABULL_PGLITE_DIR = tempPgliteDir
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    await closeDb()
    await seedBaseConnection()
  })

  afterEach(async () => {
    mock.restore()
    mock.module('../lib/alert-resolution', () => realAlertResolutionModule)
    mock.module('../lib/redis', () => realRedisModule)
    await closeDb()
    mutableEnv.DATABASE_URL = originalDatabaseUrl
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = originalSecretEncryptionKey

    if (originalPgliteDir) {
      process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    } else {
      delete process.env.DURABULL_PGLITE_DIR
    }

    if (tempPgliteDir) {
      await rm(tempPgliteDir, { recursive: true, force: true })
      tempPgliteDir = ''
    }
  })

  it('creates a connection-scoped Redis health rule', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Redis memory pressure',
        type: 'redis_health',
        queueName: null,
        queueFilterMode: null,
        filterQueueNames: [],
        config: { metric: 'memory_usage_percent', threshold: 80 },
        notificationChannels: [],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      rule: {
        name: 'Redis memory pressure',
        type: 'redis_health',
        queueName: null,
        queueFilterMode: null,
        filterQueueNames: [],
        config: { metric: 'memory_usage_percent', threshold: 80 },
      },
    })
  })

  it.each([
    [
      'workers_missing',
      { minWorkers: 2, missingMinutes: 5, onlyWhenWaiting: false },
      [{ missingMinutes: 0 }, { missingMinutes: 5, minWorkers: 0 }, { minWorkers: 1 }],
    ],
    [
      'backlog',
      { minWaiting: 100, backlogMinutes: 5 },
      [{ minWaiting: 100 }, { minWaiting: 1.5, backlogMinutes: 5 }],
    ],
    ['schedule_missed', { graceMinutes: 10 }, [{}, { graceMinutes: 1441 }]],
  ])('checks the config of %s rules', async (type, config, invalid) => {
    const app = await createAlertsRouteApp()
    const create = (body: Record<string, unknown>) =>
      app.request(
        '/rules',
        jsonRequest({ name: type, type, queueFilterMode: 'exclude', config: body })
      )

    const created = await create(config)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ rule: { type, config } })
    for (const body of invalid) expect((await create(body)).status).toBe(400)
  })

  it('says in a live test why workers cannot be counted, for a queue the rule watches', async () => {
    const asked: string[] = []
    const denied = Object.assign(new Error('NOPERM no permissions'), { name: 'ReplyError' })
    mock.module('../lib/redis', () => ({
      ...realRedisModule,
      getQueue: async (_id: string, _url: string, name: string) => {
        asked.push(name)
        return {
          name,
          opts: { prefix: 'bull' },
          keys: {},
          getJobCounts: async () => ({ failed: 0, waiting: 3, active: 0, completed: 0 }),
          getMetrics: async () => ({ meta: { count: 0 }, data: [] }),
          client: Promise.resolve({
            info: async () => {
              throw denied
            },
            durabullQueueSignals: async () => [Date.now(), 0, 0, 9, 0, 0, 0, [], 3],
          }),
        }
      },
    }))
    for (const name of ['a-first', 'b-second']) await seedDiscoveredQueue(name)
    const rule = {
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      name: 'Workers',
      type: 'workers_missing' as const,
      config: { missingMinutes: 5 },
      cooldownMinutes: 30,
      filterQueueNames: ['b-second'],
    }
    const included = await alertRuleRepository.create({ ...rule, queueFilterMode: 'include' })
    const excluded = await alertRuleRepository.create({
      ...rule,
      queueFilterMode: 'exclude',
      filterQueueNames: ['a-first'],
    })

    const app = await createAlertsRouteApp()
    for (const { id } of [included, excluded]) {
      const response = await app.request(`/rules/${id}/test`, { method: 'POST' })
      expect(await response.json()).toMatchObject({
        evaluation: {
          triggered: false,
          available: false,
          needsSetup: true,
          summary: expect.stringContaining('may not run CLIENT LIST'),
        },
      })
    }
    expect(asked).toEqual(['b-second', 'b-second'])
  })

  it('lists workers rules with the reason why the monitor cannot check them', async () => {
    const rule = {
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      cooldownMinutes: 30,
    }
    const workers = { type: 'workers_missing' as const, config: { missingMinutes: 5 } }
    await alertRuleRepository.create({ ...rule, ...workers, name: 'on' })
    await alertRuleRepository.create({ ...rule, ...workers, name: 'off', enabled: false })
    await alertRuleRepository.create({
      ...rule,
      name: 'other',
      type: 'backlog',
      config: { minWaiting: 5, backlogMinutes: 5 },
    })
    const app = await createAlertsRouteApp()
    const reasons = async (queueName: string, stored: Record<string, unknown>) => {
      await alertCheckCursorRepository.upsert({
        connectionId: TEST_CONNECTION_ID,
        queueName,
        lastCheckedAt: new Date(),
        lastFailedCount: 0,
        lastCompletedCount: 0,
        lastMetricsSnapshot: { history: { q: { n: 0, u: 1, k: {}, ...stored } } },
      })
      const { rules } = (await (await app.request('/rules')).json()) as {
        rules: Array<{ name: string; cannotCheck: string | null }>
      }
      return Object.fromEntries(rules.map(({ name, cannotCheck }) => [name, cannotCheck]))
    }
    const none = { on: null, off: null, other: null }
    expect(await reasons('a', {})).toEqual(none)
    const now = Date.now()
    expect(await reasons('b', { t: now - 1_000, p: 'forbidden' })).toEqual({
      ...none,
      on: expect.stringContaining('may not run CLIENT LIST'),
    })
    expect(await reasons('c', { t: now - 500, p: 'from_a_newer_release' })).toEqual(none)
    expect(await reasons('d', { t: now })).toEqual(none)
  })

  it('lists every rule that Redis refuses with the reason', async () => {
    const base = {
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      cooldownMinutes: 30,
      config: {},
    }
    for (const [name, type, enabled] of [
      ['stalled', 'queue_stalled', true],
      ['backlog', 'backlog', true],
      ['off', 'backlog', false],
      ['redis', 'redis_health', true],
    ] as const) {
      await alertRuleRepository.create({ ...base, name, type, enabled })
    }
    const app = await createAlertsRouteApp()
    const refused = async (isTotal: boolean, age = 0) => {
      await alertCheckCursorRepository.upsert({
        connectionId: TEST_CONNECTION_ID,
        queueName: '__durabull_internal__:refusals',
        lastCheckedAt: new Date(Date.now() - age),
        lastFailedCount: 0,
        lastCompletedCount: 0,
        lastMetricsSnapshot: {
          kind: 'refusals',
          refusals: [{ queueName: 'a', reason: 'The Redis user lacks a permission.', isTotal }],
        },
      })
      const { rules } = (await (await app.request('/rules')).json()) as {
        rules: Array<{ name: string; cannotCheck: string | null }>
      }
      for (const { cannotCheck } of rules) {
        expect([
          null,
          'Redis refuses what this rule needs. The Redis user lacks a permission.',
        ]).toContain(cannotCheck)
      }
      return rules.flatMap((rule) => (rule.cannotCheck ? [rule.name] : [])).sort()
    }
    expect(await refused(true, 25 * 60 * 60_000)).toEqual([])
    expect(await refused(true)).toEqual(['backlog', 'stalled'])
    expect(await refused(false)).toEqual(['backlog'])
  })

  it('rejects invalid rule configs on create', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Failure spike',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 0, windowMinutes: 5 },
        notificationChannels: [],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('Invalid config'),
    })
  })

  it('rejects multiple Linear notification channels', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Too many Linear routes',
        type: 'job_failed',
        queueName: 'email-send',
        config: { maxIssuesPerPoll: 10 },
        notificationChannels: [
          { type: 'linear', target: 'org-default', teamId: 'team-1' },
          { type: 'linear', target: 'org-default', teamId: 'team-2' },
        ],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Only one Linear notification channel is supported per rule.',
    })
  })

  it('rejects saved webhook destinations that do not exist', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Missing webhook destination',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [
          { type: 'webhook', destinationId: '11111111-1111-4111-8111-111111111111' },
        ],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Webhook destination not found.' })
  })

  it('rejects disabled saved webhook destinations', async () => {
    const app = await createAlertsRouteApp()
    const destination = await alertWebhookDestinationRepository.create({
      organizationId: TEST_ORG_ID,
      name: 'Incident intake',
      url: 'https://example.com/durabull',
      enabled: false,
    })

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Disabled webhook destination',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [{ type: 'webhook', destinationId: destination.id }],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Destination "Incident intake" is disabled.',
    })
  })

  it('creates rules with valid saved webhook destinations', async () => {
    const app = await createAlertsRouteApp()
    const destination = await alertWebhookDestinationRepository.create({
      organizationId: TEST_ORG_ID,
      name: 'Incident intake',
      url: 'https://example.com/durabull',
    })

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Saved webhook destination',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [{ type: 'webhook', destinationId: destination.id }],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      rule: {
        notificationChannels: [{ type: 'webhook', destinationId: destination.id }],
      },
    })
  })

  it('rejects saved webhook destinations with unreadable signing secrets', async () => {
    const app = await createAlertsRouteApp()
    const destination = await alertWebhookDestinationRepository.create({
      organizationId: TEST_ORG_ID,
      name: 'Corrupt secret',
      url: 'https://example.com/durabull',
      signingSecret: 'super-secret-webhook-value',
    })
    const db = await getDb()
    await db
      .update(alertWebhookDestination)
      .set({ encryptedSigningSecret: 'enc:v1:corrupt' })
      .where(eq(alertWebhookDestination.id, destination.id))

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Corrupt saved webhook destination',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [{ type: 'webhook', destinationId: destination.id }],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Webhook destination "Corrupt secret" signing secret could not be decrypted.',
    })
  })

  it('rejects webhook channels with both custom URL and saved destination fields', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Ambiguous webhook channel',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [
          {
            type: 'webhook',
            url: 'https://example.com/durabull',
            destinationId: '11111111-1111-4111-8111-111111111111',
          },
        ],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
  })

  it('rejects duplicate custom webhook URLs on one rule', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Duplicate custom webhooks',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [
          { type: 'webhook', url: 'https://example.com/durabull' },
          { type: 'webhook', url: 'https://example.com/durabull' },
        ],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Duplicate custom webhook URLs are not allowed on the same alert rule.',
    })
  })

  it('rejects duplicate saved webhook destinations on one rule', async () => {
    const app = await createAlertsRouteApp()
    const destination = await alertWebhookDestinationRepository.create({
      organizationId: TEST_ORG_ID,
      name: 'Incident intake',
      url: 'https://example.com/durabull',
    })

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Duplicate saved webhooks',
        type: 'failure_threshold',
        queueName: 'email-send',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [
          { type: 'webhook', destinationId: destination.id },
          { type: 'webhook', destinationId: destination.id },
        ],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Each destination can only be routed once per alert rule.',
    })
  })

  it('rejects the fifty-first rule on a connection', async () => {
    for (let index = 0; index < 50; index += 1) {
      await alertRuleRepository.create({
        organizationId: TEST_ORG_ID,
        connectionId: TEST_CONNECTION_ID,
        queueName: `queue-${index}`,
        name: `Rule ${index}`,
        type: 'failure_threshold',
        config: { count: 5, windowMinutes: 5 },
        cooldownMinutes: 30,
      })
    }

    const app = await createAlertsRouteApp()
    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Rule 51',
        type: 'failure_threshold',
        queueName: 'overflow',
        config: { count: 5, windowMinutes: 5 },
        notificationChannels: [],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Maximum of 50 alert rules per connection',
    })
  })

  it('resolves active incidents when a rule is muted', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Mute me',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })

    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Incident is firing',
      context: {},
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })

    expect(response.status).toBe(200)

    const events = await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 10 })
    expect(events).toHaveLength(1)
    expect(events[0]?.id).toBe(event.id)
    expect(events[0]?.status).toBe('resolved')
    const updatedRule = await alertRuleRepository.findById(rule.id, TEST_ORG_ID)
    expect(updatedRule?.enabled).toBe(false)
  })

  it('queues bounded external cleanup and hides a rule immediately when deletion is requested', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Delete me',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Incident is firing',
      context: {},
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}`, { method: 'DELETE' })

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ success: true, deletionPending: true })
    expect(await alertRuleRepository.findById(rule.id, TEST_ORG_ID)).toBeNull()
    expect(await alertRuleRepository.findDeletionRequested()).toEqual([
      expect.objectContaining({
        id: rule.id,
        enabled: false,
        deletionRequestedAt: expect.any(Date),
      }),
    ])
    expect(await alertEventRepository.findById(event.id, TEST_ORG_ID)).toMatchObject({
      status: 'resolved',
      linearResolutionSyncPending: true,
    })

    const [claimedRule] = await alertRuleRepository.claimDeletionRequested(1, 'test-delete-worker')
    expect(claimedRule?.id).toBe(rule.id)
    await realAlertResolutionModule.finalizePendingAlertRuleDeletion(
      claimedRule!,
      'test-delete-worker'
    )
    expect(await alertRuleRepository.findDeletionRequested()).toEqual([])
    expect(await alertEventRepository.findById(event.id, TEST_ORG_ID)).toBeNull()
  })

  it('does not block rule deletion requests on an unavailable external provider', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Keep until synchronized',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Incident is firing',
      context: {},
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}`, { method: 'DELETE' })

    expect(response.status).toBe(202)
    expect(await alertRuleRepository.findById(rule.id, TEST_ORG_ID)).toBeNull()
    expect(await alertEventRepository.findById(event.id, TEST_ORG_ID)).toMatchObject({
      status: 'resolved',
      linearResolutionSyncPending: true,
    })
  })

  it('resolves active incidents when a rule changes between queue and Redis scope', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Queue pressure',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Queue pressure is high',
      context: {},
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'redis_health',
        config: { metric: 'memory_usage_percent', threshold: 80 },
      }),
    })

    expect(response.status).toBe(200)
    const events = await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 10 })
    expect(events).toHaveLength(1)
    expect(events[0]?.id).toBe(event.id)
    expect(events[0]?.status).toBe('resolved')
  })

  it('resolves an active Redis incident when its metric changes', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: null,
      name: 'Redis memory pressure',
      type: 'redis_health',
      config: { metric: 'memory_usage_percent', threshold: 80 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'Redis server',
      type: rule.type,
      status: 'firing',
      summary: 'Redis memory pressure is high',
      context: { metric: 'memory_usage_percent', value: 90, threshold: 80 },
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { metric: 'cpu_usage_percent', threshold: 75 } }),
    })

    expect(response.status).toBe(200)
    const events = await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 10 })
    expect(events).toHaveLength(1)
    expect(events[0]?.id).toBe(event.id)
    expect(events[0]?.status).toBe('resolved')
  })

  it('keeps an active Redis incident open when only its threshold changes', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: null,
      name: 'Redis memory pressure',
      type: 'redis_health',
      config: { metric: 'memory_usage_percent', threshold: 80 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'Redis server',
      type: rule.type,
      status: 'firing',
      summary: 'Redis memory pressure is high',
      context: { metric: 'memory_usage_percent', value: 90, threshold: 80 },
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { metric: 'memory_usage_percent', threshold: 85 } }),
    })

    expect(response.status).toBe(200)
    const events = await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 10 })
    expect(events).toHaveLength(1)
    expect(events[0]?.id).toBe(event.id)
    expect(events[0]?.status).toBe('firing')
  })

  it('returns a 400 from the live test endpoint when no queue is available yet', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: null,
      name: 'Any queue failures',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}/test`, { method: 'POST' })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'No queue available to test this rule yet',
    })
  })

  it('says in the live test which command Redis refuses, but not to whom', async () => {
    mock.module('../lib/redis', () => ({
      ...realRedisModule,
      getQueue: async () => ({
        getJobCounts: async () => {
          throw new Error("NOPERM User acme-ops has no permissions to run the 'evalsha' command")
        },
        getMetrics: async () => ({ meta: { count: 0 }, data: [] }),
      }),
    }))
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Refused',
      type: 'queue_stalled',
      config: { stalledMinutes: 5 },
      cooldownMinutes: 30,
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}/test`, { method: 'POST' })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Durabull cannot check this queue. The Redis user is not allowed to run EVALSHA.',
    })
  })

  it('returns a live evaluation snapshot without persisting a firing event', async () => {
    const getQueueMock = mock(async () => ({
      getJobCounts: async () => ({
        failed: 12,
        waiting: 1,
        active: 0,
        completed: 80,
      }),
      getMetrics: async (metric: string) => ({
        meta: { count: metric === 'failed' ? 12 : 80 },
        data: metric === 'failed' ? [7, 5] : [40, 40],
      }),
    }))
    mock.module('../lib/redis', () => ({
      ...realRedisModule,
      getQueue: getQueueMock,
    }))

    await seedDiscoveredQueue('email-send')
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: null,
      queueFilterMode: 'exclude',
      filterQueueNames: [],
      name: 'Live test',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    await alertCheckCursorRepository.upsert({
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      lastCheckedAt: new Date(Date.now() - 5 * 60_000),
      lastFailedCount: 2,
      lastCompletedCount: 70,
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}/test`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(getQueueMock).toHaveBeenCalledTimes(1)

    const body = (await response.json()) as {
      evaluation: { triggered: boolean; context: { delta: number } }
      snapshot: { queueName: string }
    }
    expect(body.snapshot.queueName).toBe('email-send')
    expect(body.evaluation.triggered).toBe(true)
    expect(body.evaluation.context.delta).toBe(10)

    const events = await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 10 })
    expect(events).toHaveLength(0)
  })

  it('runs a live Redis health evaluation without requiring a queue', async () => {
    const infoMock = mock(async () =>
      [
        '# Memory',
        'used_memory:94371840',
        'maxmemory:104857600',
        'total_system_memory:1073741824',
        '# CPU',
        'used_cpu_sys:4',
        'used_cpu_user:6',
      ].join('\r\n')
    )
    mock.module('../lib/redis', () => ({
      ...realRedisModule,
      getRedis: mock(async () => ({ info: infoMock })),
    }))

    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: null,
      name: 'Redis memory pressure',
      type: 'redis_health',
      config: { metric: 'memory_usage_percent', threshold: 80 },
      cooldownMinutes: 30,
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/rules/${rule.id}/test`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(infoMock).toHaveBeenCalledTimes(1)
    expect(await response.json()).toMatchObject({
      evaluation: {
        triggered: true,
        context: { metric: 'memory_usage_percent', value: 90, threshold: 80 },
      },
      snapshot: {
        kind: 'redis_health',
        connectionName: 'Primary Redis',
        metrics: { memoryUsagePercent: 90 },
      },
    })

    expect(await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 10 })).toHaveLength(0)
  })

  it('lists connection events and resolves them through the API', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Incident history',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })

    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Needs action',
      context: { jobId: 'job-1' },
      firedAt: new Date(),
    })

    await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'reports',
      type: rule.type,
      status: 'firing',
      summary: 'Different job',
      context: { jobId: 'job-2' },
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()

    const listResponse = await app.request('/events?status=firing')
    expect(listResponse.status).toBe(200)
    expect(await listResponse.json()).toMatchObject({
      events: [
        expect.objectContaining({ status: 'firing' }),
        expect.objectContaining({ status: 'firing' }),
      ],
    })

    const filteredResponse = await app.request(
      '/events?status=firing&queueName=email-send&jobId=job-1'
    )
    expect(filteredResponse.status).toBe(200)
    const filteredBody = (await filteredResponse.json()) as { events: unknown[] }
    expect(filteredBody.events).toHaveLength(1)
    expect(filteredBody.events[0]).toMatchObject({ id: event.id, status: 'firing' })

    const resolveResponse = await app.request(`/events/${event.id}/resolve`, { method: 'POST' })
    expect(resolveResponse.status).toBe(200)
    expect(await resolveResponse.json()).toMatchObject({
      event: expect.objectContaining({ id: event.id, status: 'resolved' }),
    })

    const resolved = await alertEventRepository.findById(event.id, TEST_ORG_ID)
    const repeated = await app.request(`/events/${event.id}/resolve`, { method: 'POST' })
    expect(repeated.status).toBe(409)
    expect(await repeated.json()).toEqual({ error: 'This alert event is already resolved.' })
    // A repeat request must not reset the durable cleanup lease or retry state.
    expect(await alertEventRepository.findById(event.id, TEST_ORG_ID)).toEqual(resolved)
  })

  it('returns a conflict when a concurrent request wins event resolution', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Concurrent resolution',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      summary: 'Concurrent incident',
      firedAt: new Date(),
    })
    const originalResolve = alertEventRepository.resolve.bind(alertEventRepository)
    const resolveSpy = spyOn(alertEventRepository, 'resolve').mockImplementationOnce(
      async (...args) => {
        await originalResolve(...args)
        return null
      }
    )
    try {
      const app = await createAlertsRouteApp()
      const response = await app.request(`/events/${event.id}/resolve`, { method: 'POST' })
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: 'The alert event changed before it could be resolved.',
      })
    } finally {
      resolveSpy.mockRestore()
    }
  })

  it('retries a failed delivery and re-attempts it through the API', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Retryable incident',
      type: 'job_failed',
      config: { maxIssuesPerPoll: 10 },
      notificationChannels: [{ type: 'linear', target: 'org-default', teamId: 'INTAKE' }],
      cooldownMinutes: 30,
    })

    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Linear delivery failed',
      context: { jobId: 'job-1' },
      firedAt: new Date(),
    })

    await alertDeliveryRepository.enqueueMany([
      {
        alertEventId: event.id,
        organizationId: TEST_ORG_ID,
        channelType: 'linear',
        target: 'org-default:INTAKE',
        providerMetadata: { type: 'linear', target: 'org-default', teamId: 'INTAKE' },
      },
    ])

    const [claimed] = await alertDeliveryRepository.claimDueForEvent(event.id)
    expect(claimed).toBeDefined()
    await alertDeliveryRepository.markFailed(claimed.id, {
      error: 'Linear integration is not configured for this organization.',
      retryable: false,
      expectedClaimedAt: claimed.claimedAt as Date,
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/events/${event.id}/deliveries/${claimed.id}/retry`, {
      method: 'POST',
    })

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      event: { deliveries: Array<{ id: string; status: string; attemptCount: number }> }
    }
    const delivery = body.event.deliveries.find((entry) => entry.id === claimed.id)
    expect(delivery?.status).toBe('failed')
    expect(delivery?.attemptCount).toBe(2)
  })

  it('retries only the targeted delivery when other deliveries are also due', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Multi-channel incident',
      type: 'job_failed',
      config: { maxIssuesPerPoll: 10 },
      notificationChannels: [
        { type: 'email', target: 'ops@example.com' },
        { type: 'linear', target: 'org-default', teamId: 'INTAKE' },
      ],
      cooldownMinutes: 30,
    })

    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'One channel failed',
      context: { jobId: 'job-1' },
      firedAt: new Date(),
    })

    const [emailDelivery, linearDelivery] = await alertDeliveryRepository.enqueueMany([
      {
        alertEventId: event.id,
        organizationId: TEST_ORG_ID,
        channelType: 'email',
        target: 'ops@example.com',
      },
      {
        alertEventId: event.id,
        organizationId: TEST_ORG_ID,
        channelType: 'linear',
        target: 'org-default:INTAKE',
        providerMetadata: { type: 'linear', target: 'org-default', teamId: 'INTAKE' },
      },
    ])

    const [claimedLinear] = await alertDeliveryRepository.claimById(linearDelivery!.id, event.id)
    await alertDeliveryRepository.markFailed(claimedLinear!.id, {
      error: 'Linear integration is not configured for this organization.',
      retryable: false,
      expectedClaimedAt: claimedLinear!.claimedAt as Date,
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(
      `/events/${event.id}/deliveries/${linearDelivery!.id}/retry`,
      { method: 'POST' }
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      event: { deliveries: Array<{ id: string; status: string; attemptCount: number }> }
    }
    const retried = body.event.deliveries.find((entry) => entry.id === linearDelivery!.id)
    const untouched = body.event.deliveries.find((entry) => entry.id === emailDelivery!.id)

    expect(retried?.status).toBe('failed')
    expect(retried?.attemptCount).toBe(2)
    expect(untouched?.status).toBe('pending')
    expect(untouched?.attemptCount).toBe(0)
  })

  it('returns 404 when retrying a delivery that is not in a retryable state', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Pending delivery',
      type: 'job_failed',
      config: { maxIssuesPerPoll: 10 },
      notificationChannels: [{ type: 'linear', target: 'org-default', teamId: 'INTAKE' }],
      cooldownMinutes: 30,
    })

    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Pending linear delivery',
      context: {},
      firedAt: new Date(),
    })

    const [pending] = await alertDeliveryRepository.enqueueMany([
      {
        alertEventId: event.id,
        organizationId: TEST_ORG_ID,
        channelType: 'linear',
        target: 'org-default:INTAKE',
        providerMetadata: { type: 'linear', target: 'org-default', teamId: 'INTAKE' },
      },
    ])

    const app = await createAlertsRouteApp()
    const response = await app.request(`/events/${event.id}/deliveries/${pending.id}/retry`, {
      method: 'POST',
    })

    expect(response.status).toBe(404)
  })

  it('rejects webhook URLs that target private networks', async () => {
    const app = await createAlertsRouteApp()

    const response = await app.request(
      '/rules',
      jsonRequest({
        name: 'Webhook SSRF guard',
        type: 'job_failed',
        queueName: 'email-send',
        config: { maxIssuesPerPoll: 10 },
        notificationChannels: [{ type: 'webhook', url: 'https://127.0.0.1/hook' }],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('private or local IP'),
    })
  })

  it('masks webhook secrets when returning alert rules', async () => {
    const app = await createAlertsRouteApp()

    const createResponse = await app.request(
      '/rules',
      jsonRequest({
        name: 'Webhook secret masking',
        type: 'job_failed',
        queueName: 'email-send',
        config: { maxIssuesPerPoll: 10 },
        notificationChannels: [
          {
            type: 'webhook',
            url: 'https://example.com/hook',
            secret: 'abcdefghijklmnop',
          },
        ],
        cooldownMinutes: 30,
        enabled: true,
      })
    )

    expect(createResponse.status).toBe(201)
    const createBody = (await createResponse.json()) as {
      rule: { notificationChannels: Array<Record<string, unknown>> }
    }
    expect(createBody.rule.notificationChannels[0]).toEqual({
      type: 'webhook',
      url: 'https://example.com/hook',
      secretConfigured: true,
      secretLast4: 'mnop',
    })

    const listResponse = await app.request('/rules')
    const listBody = (await listResponse.json()) as {
      rules: Array<{ notificationChannels: Array<Record<string, unknown>> }>
    }
    expect(listBody.rules[0]?.notificationChannels[0]).toEqual({
      type: 'webhook',
      url: 'https://example.com/hook',
      secretConfigured: true,
      secretLast4: 'mnop',
    })
  })

  it('masks webhook secrets in event delivery metadata', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Webhook delivery masking',
      type: 'job_failed',
      config: { maxIssuesPerPoll: 10 },
      notificationChannels: [
        {
          type: 'webhook',
          url: 'https://example.com/hook',
          secret: 'abcdefghijklmnop',
        },
      ],
      cooldownMinutes: 30,
    })

    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Webhook delivery test',
      context: {},
      firedAt: new Date(),
    })

    await alertDeliveryRepository.enqueueMany([
      {
        alertEventId: event.id,
        organizationId: TEST_ORG_ID,
        channelType: 'webhook',
        target: 'https://example.com/hook',
        providerMetadata: {
          type: 'webhook',
          url: 'https://example.com/hook',
          secret: 'abcdefghijklmnop',
          httpStatus: 503,
        },
      },
    ])

    const app = await createAlertsRouteApp()
    const response = await app.request('/events?status=firing')
    expect(response.status).toBe(200)

    const body = (await response.json()) as {
      events: Array<{
        deliveries: Array<{ providerMetadata?: Record<string, unknown> }>
      }>
    }
    const delivery = body.events.find((entry) => entry.deliveries.length > 0)?.deliveries[0]
    expect(delivery?.providerMetadata).toEqual({
      type: 'webhook',
      url: 'https://example.com/hook',
      httpStatus: 503,
      secretConfigured: true,
      secretLast4: 'mnop',
    })
    expect(delivery?.providerMetadata?.secret).toBeUndefined()
  })

  it('snoozes and unsnoozes a rule without touching its open incidents', async () => {
    const app = await createAlertsRouteApp()
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Failure threshold',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Open incident',
      firedAt: new Date(),
    })

    const snoozeResponse = await app.request(
      `/rules/${rule.id}/snooze`,
      jsonRequest({ minutes: 60 })
    )
    expect(snoozeResponse.status).toBe(200)
    const snoozed = (await snoozeResponse.json()) as {
      rule: { state: string; mutedUntil: string | null }
    }
    expect(snoozed.rule.state).toBe('snoozed')
    expect(new Date(snoozed.rule.mutedUntil ?? 0).getTime()).toBeGreaterThan(Date.now())

    // Snooze must not resolve open incidents (unlike disabling the rule).
    const stillFiring = await alertEventRepository.findById(event.id, TEST_ORG_ID)
    expect(stillFiring?.status).toBe('firing')

    const unsnoozeResponse = await app.request(`/rules/${rule.id}/snooze`, { method: 'DELETE' })
    expect(unsnoozeResponse.status).toBe(200)
    const unsnoozed = (await unsnoozeResponse.json()) as {
      rule: { state: string; mutedUntil: string | null }
    }
    expect(unsnoozed.rule.state).toBe('active')
    expect(unsnoozed.rule.mutedUntil).toBeNull()
  })

  it('validates snooze payloads and rule existence', async () => {
    const app = await createAlertsRouteApp()

    const missing = await app.request(
      '/rules/66666666-6666-4666-8666-666666666666/snooze',
      jsonRequest({ minutes: 60 })
    )
    expect(missing.status).toBe(404)

    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Failure threshold',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })

    const tooLong = await app.request(`/rules/${rule.id}/snooze`, jsonRequest({ minutes: 10081 }))
    expect(tooLong.status).toBe(400)
  })

  it('acknowledges firing events with the current user and rejects repeats', async () => {
    await seedUser('user-ack', 'Ada Operator')
    const app = await createAlertsRouteApp({ userId: 'user-ack', userName: 'Ada Operator' })

    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Failure threshold',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Open incident',
      firedAt: new Date(),
    })

    const response = await app.request(`/events/${event.id}/acknowledge`, { method: 'POST' })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      event: { acknowledgedBy: string | null; acknowledgedByName: string | null }
    }
    expect(body.event.acknowledgedBy).toBe('user-ack')
    expect(body.event.acknowledgedByName).toBe('Ada Operator')

    const repeat = await app.request(`/events/${event.id}/acknowledge`, { method: 'POST' })
    expect(repeat.status).toBe(409)

    const unack = await app.request(`/events/${event.id}/acknowledge`, { method: 'DELETE' })
    expect(unack.status).toBe(200)

    const listResponse = await app.request('/events?acknowledged=false')
    const list = (await listResponse.json()) as { events: Array<{ id: string }> }
    expect(list.events.some((entry) => entry.id === event.id)).toBe(true)
  })

  it('requires an authenticated user to acknowledge', async () => {
    const app = await createAlertsRouteApp()
    const response = await app.request('/events/66666666-6666-4666-8666-666666666666/acknowledge', {
      method: 'POST',
    })
    expect(response.status).toBe(401)
  })

  it('refuses to resolve suppressed events', async () => {
    await seedUser('user-res', 'Res Olver')
    const app = await createAlertsRouteApp({ userId: 'user-res' })

    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Failure threshold',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const anchor = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'resolved',
      summary: 'Anchor incident',
      firedAt: new Date(),
    })
    const suppression = await alertEventRepository.upsertSuppressed({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      summary: 'Suppressed during cooldown',
      context: {},
      dedupeKey: `suppressed:${anchor.id}`,
    })
    const suppressed = suppression?.event
    expect(suppressed).toBeDefined()

    const response = await app.request(`/events/${suppressed!.id}/resolve`, { method: 'POST' })
    expect(response.status).toBe(409)

    // Acknowledging suppressed events is rejected too (not firing).
    const ack = await app.request(`/events/${suppressed!.id}/acknowledge`, { method: 'POST' })
    expect(ack.status).toBe(409)
  })

  it('reports rule state in list responses', async () => {
    const app = await createAlertsRouteApp()
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Failure threshold',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    await alertRuleRepository.setMutedUntil(
      rule.id,
      TEST_ORG_ID,
      new Date(Date.now() + 60 * 60_000)
    )

    const response = await app.request('/rules')
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      rules: Array<{ id: string; state: string; mutedUntil: string | null }>
    }
    expect(body.rules.find((entry) => entry.id === rule.id)?.state).toBe('snoozed')
  })

  it('scopes resolve/acknowledge/unacknowledge to the URL connection, not just the org', async () => {
    await seedUser('user-scope', 'Scope Tester')
    const app = await createAlertsRouteApp({ userId: 'user-scope' })

    const otherConnectionId = '66666666-6666-4666-8666-666666666666'
    const db = await getDb()
    await db.insert(redisConnection).values({
      id: otherConnectionId,
      name: 'Other Redis',
      url: 'redis://localhost:6379/1',
      environment: 'development',
      isDefault: false,
      organizationId: TEST_ORG_ID,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: otherConnectionId,
      queueName: 'email-send',
      name: 'Other connection rule',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: otherConnectionId,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Belongs to a different connection',
      firedAt: new Date(),
    })

    // The route app is scoped to TEST_CONNECTION_ID; this event belongs to
    // otherConnectionId and must not be actionable from here.
    const ackResponse = await app.request(`/events/${event.id}/acknowledge`, { method: 'POST' })
    expect(ackResponse.status).toBe(404)

    const resolveResponse = await app.request(`/events/${event.id}/resolve`, { method: 'POST' })
    expect(resolveResponse.status).toBe(404)

    const unchanged = await alertEventRepository.findById(event.id, TEST_ORG_ID)
    expect(unchanged?.status).toBe('firing')
    expect(unchanged?.acknowledgedAt).toBeNull()

    const unackResponse = await app.request(`/events/${event.id}/acknowledge`, {
      method: 'DELETE',
    })
    expect(unackResponse.status).toBe(404)
  })

  it('bulk resolves firing events scoped to the connection', async () => {
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Job failures',
      type: 'job_failed',
      config: {},
      cooldownMinutes: 30,
    })

    const firingEvent = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'firing',
      summary: 'Job job-1 failed in email-send',
      context: { jobId: 'job-1' },
      firedAt: new Date(),
    })

    const alreadyResolvedEvent = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: rule.type,
      status: 'resolved',
      summary: 'Job job-2 failed in email-send',
      context: { jobId: 'job-2' },
      firedAt: new Date(),
      resolvedAt: new Date(),
    })

    // Same org, different connection — the connection-scoped route must not touch it.
    const db = await getDb()
    const otherConnectionId = '66666666-6666-4666-8666-666666666666'
    const now = new Date()
    await db.insert(redisConnection).values({
      id: otherConnectionId,
      name: 'Secondary Redis',
      url: 'redis://localhost:6380/0',
      environment: 'development',
      isDefault: false,
      organizationId: TEST_ORG_ID,
      createdAt: now,
      updatedAt: now,
    })
    const otherRule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: otherConnectionId,
      queueName: 'email-send',
      name: 'Other job failures',
      type: 'job_failed',
      config: {},
      cooldownMinutes: 30,
    })
    const otherConnectionEvent = await alertEventRepository.create({
      alertRuleId: otherRule.id,
      organizationId: TEST_ORG_ID,
      connectionId: otherConnectionId,
      queueName: 'email-send',
      type: otherRule.type,
      status: 'firing',
      summary: 'Job job-3 failed in email-send',
      context: { jobId: 'job-3' },
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(
      '/events/resolve-bulk',
      jsonRequest({
        eventIds: [firingEvent.id, alreadyResolvedEvent.id, otherConnectionEvent.id],
      })
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      resolvedCount: number
      events: Array<{ id: string; status: string }>
    }
    expect(body.resolvedCount).toBe(1)
    expect(body.events[0]?.id).toBe(firingEvent.id)
    expect(body.events[0]?.status).toBe('resolved')

    const untouched = await alertEventRepository.findById(otherConnectionEvent.id, TEST_ORG_ID)
    expect(untouched?.status).toBe('firing')
  })

  it('rejects bulk resolve payloads without event ids', async () => {
    const app = await createAlertsRouteApp()
    const response = await app.request('/events/resolve-bulk', jsonRequest({ eventIds: [] }))
    expect(response.status).toBe(400)
  })

  it('filters events by alertRuleId', async () => {
    const ruleA = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Rule A',
      type: 'job_failed',
      config: {},
      cooldownMinutes: 30,
    })
    const ruleB = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Rule B',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })

    const eventA = await alertEventRepository.create({
      alertRuleId: ruleA.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: ruleA.type,
      status: 'firing',
      summary: 'Job job-1 failed in email-send',
      context: { jobId: 'job-1' },
      firedAt: new Date(),
    })
    await alertEventRepository.create({
      alertRuleId: ruleB.id,
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      type: ruleB.type,
      status: 'firing',
      summary: 'Failure spike',
      context: {},
      firedAt: new Date(),
    })

    const app = await createAlertsRouteApp()
    const response = await app.request(`/events?alertRuleId=${ruleA.id}`)
    expect(response.status).toBe(200)

    const body = (await response.json()) as { events: Array<{ id: string }> }
    expect(body.events).toHaveLength(1)
    expect(body.events[0]?.id).toBe(eventA.id)
  })

  it('remembers when a PagerDuty destination was added to a rule, whatever the client says', async () => {
    const create = (name: string) =>
      alertDestinationRepository.create({
        organizationId: TEST_ORG_ID,
        name,
        type: 'pagerduty',
        signingSecret: '0123456789abcdef0123456789abcdef',
        config: { region: 'us' },
      })
    const first = await create('First')
    const second = await create('Second')
    const rule = await alertRuleRepository.create({
      organizationId: TEST_ORG_ID,
      connectionId: TEST_CONNECTION_ID,
      queueName: 'email-send',
      name: 'Failed jobs',
      type: 'job_failed',
      config: {},
      notificationChannels: [{ type: 'destination', destinationId: first.id }],
      cooldownMinutes: 30,
    })
    const app = await createAlertsRouteApp()
    const patch = (ids: string[], extra = {}) =>
      app.request(`/rules/${rule.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          notificationChannels: ids.map((destinationId) => ({
            type: 'destination',
            destinationId,
            ...extra,
          })),
        }),
      })
    const save = async (ids: string[]) => {
      const response = await patch(ids)
      expect(response.status).toBe(200)
      expect(await response.text()).not.toContain('addedAt')
      const saved = await alertRuleRepository.findById(rule.id, TEST_ORG_ID)
      return (saved?.notificationChannels ?? []) as Array<{
        destinationId: string
        addedAt?: string
      }>
    }

    expect((await patch([second.id], { addedAt: '2000-01-01T00:00:00.000Z' })).status).toBe(400)
    const before = Date.now()
    const added = await save([first.id, second.id])
    expect(added[0]?.addedAt).toBeUndefined()
    expect(Date.parse(added[1]?.addedAt ?? '')).toBeGreaterThanOrEqual(before)

    expect(await save([second.id, first.id])).toEqual([added[1], added[0]] as never)
  })

  describe('suggested alerts', () => {
    const suggestion = {
      name: 'Failure spike',
      type: 'failure_threshold',
      queueName: null,
      queueFilterMode: 'exclude',
      filterQueueNames: [],
      config: { count: 5, windowMinutes: 5 },
      onlyIfMissing: true,
    }

    async function postRule(body: Record<string, unknown>) {
      const app = await createAlertsRouteApp()
      const response = await app.request('/rules', jsonRequest(body))
      const json = (await response.json()) as { rule: { id: string }; created: boolean }
      return { status: response.status, ...json }
    }

    it('keeps the rule that already watches the same thing', async () => {
      const first = await postRule(suggestion)
      expect(first).toMatchObject({ status: 201, created: true })

      // Edited meanwhile: another name and threshold still watch the same queues.
      const again = await postRule({
        ...suggestion,
        name: 'Renamed',
        config: { count: 50, windowMinutes: 10 },
      })
      expect(again).toMatchObject({ status: 200, created: false, rule: { id: first.rule.id } })
      expect(await alertRuleRepository.countByConnection(TEST_CONNECTION_ID, TEST_ORG_ID)).toBe(1)
    })

    it('adds a rule of another type, for other queues or for another Redis metric', async () => {
      await postRule(suggestion)
      const redisHealth = { ...suggestion, type: 'redis_health' }
      for (const other of [
        { ...suggestion, type: 'backlog', config: { minWaiting: 1000, backlogMinutes: 10 } },
        { ...suggestion, filterQueueNames: ['email-send'] },
        { ...suggestion, queueFilterMode: 'include', filterQueueNames: ['email-send'] },
        { ...redisHealth, config: { metric: 'memory_usage_percent', threshold: 80 } },
        { ...redisHealth, config: { metric: 'blocked_clients', threshold: 80 } },
      ]) {
        expect(await postRule(other)).toMatchObject({ status: 201, created: true })
      }
    })

    it('creates one rule when two requests arrive together', async () => {
      const results = await Promise.all([1, 2, 3, 4].map(() => postRule(suggestion)))
      expect(results.filter((result) => result.created)).toHaveLength(1)
      expect(new Set(results.map((result) => result.rule.id)).size).toBe(1)
    })

    it('knows a rule for all queues that was stored without a filter', async () => {
      const { onlyIfMissing: _, queueFilterMode: __, ...plain } = suggestion
      const first = await postRule(plain)
      expect(await postRule(suggestion)).toMatchObject({
        status: 200,
        created: false,
        rule: { id: first.rule.id },
      })
    })

    it('answers both of two parallel requests that want the last place', async () => {
      for (let index = 1; index < 50; index += 1) {
        await alertRuleRepository.create({
          organizationId: TEST_ORG_ID,
          connectionId: TEST_CONNECTION_ID,
          queueName: `queue-${index}`,
          name: `Rule ${index}`,
          type: 'failure_threshold',
          config: { count: 5, windowMinutes: 5 },
        })
      }
      // The first request is done between the second one's look at the rules and its count.
      const count = alertRuleRepository.countByConnection
      let first: Awaited<ReturnType<typeof postRule>> | undefined
      alertRuleRepository.countByConnection = async (...args) => {
        alertRuleRepository.countByConnection = count
        first = await postRule(suggestion)
        return count.apply(alertRuleRepository, args)
      }
      try {
        const second = await postRule(suggestion)
        expect(first).toMatchObject({ status: 201 })
        expect(second).toMatchObject({ status: 200, created: false, rule: { id: first?.rule.id } })
      } finally {
        alertRuleRepository.countByConnection = count
      }
    })

    it('still adds a second rule when the caller did not ask for only one', async () => {
      const { onlyIfMissing: _, ...plain } = suggestion
      expect(await postRule(plain)).toMatchObject({ status: 201, created: true })
      expect(await postRule(plain)).toMatchObject({ status: 201, created: true })
    })

    it('answers a retry although there is no room for another rule', async () => {
      const first = await postRule(suggestion)
      for (let index = 1; index < 50; index += 1) {
        await alertRuleRepository.create({
          organizationId: TEST_ORG_ID,
          connectionId: TEST_CONNECTION_ID,
          queueName: `queue-${index}`,
          name: `Rule ${index}`,
          type: 'failure_threshold',
          config: { count: 5, windowMinutes: 5 },
        })
      }
      expect(await postRule(suggestion)).toMatchObject({ status: 200, rule: { id: first.rule.id } })
      const other = {
        ...suggestion,
        type: 'backlog',
        config: { minWaiting: 1000, backlogMinutes: 10 },
      }
      expect((await postRule(other)).status).toBe(400)
    })

    /** Answers each command of the pipeline by its name and queue. */
    function mockRedis(answer: (command: string, queue: string) => unknown) {
      const asked: Array<[command: string, key: string]> = []
      const pipeline = new Proxy({} as Record<string, unknown>, {
        get: (_, command: string) =>
          command === 'exec'
            ? async () =>
                asked.map(([name, key]) => {
                  const value = answer(name, key.split(':')[1])
                  return value instanceof Error ? [value, null] : [null, value]
                })
            : (key: string) => asked.push([command, key]),
      })
      mock.module('../lib/redis', () => ({
        ...realRedisModule,
        getRedis: async () => ({ pipeline: () => pipeline }),
      }))
      return asked
    }

    const UNKNOWN = {
      hasSchedules: null,
      mostWaiting: null,
      mostFailuresLastHour: null,
      mostFailuresTenMinutes: null,
      failuresEstimated: false,
      failuresUnclear: false,
      problem: null,
    }

    async function getSuggestions(url?: string) {
      const app = await createAlertsRouteApp({ url })
      const response = await app.request('/suggestions')
      expect(response.status).toBe(200)
      return response.json()
    }

    it('measures the busiest queue in one pipeline', async () => {
      for (const name of ['a-first', 'b-second']) await seedDiscoveredQueue(name)
      const asked = mockRedis((command, queue) =>
        command === 'llen'
          ? queue === 'a-first'
            ? 300
            : 200
          : command === 'zcard'
            ? 1
            : command === 'zcount' || command === 'hexists'
              ? 0
              : []
      )
      expect(await getSuggestions()).toEqual({
        hasSchedules: true,
        mostWaiting: 301,
        mostFailuresLastHour: 0,
        mostFailuresTenMinutes: 0,
        failuresEstimated: false,
        failuresUnclear: false,
        problem: null,
      })
      expect(asked.length).toBeLessThanOrEqual(2 * 10)
    })

    it('does not claim a largest queue when there are more than it counts', async () => {
      const db = await getDb()
      const now = new Date()
      await db.insert(redisDiscoveredQueue).values(
        Array.from({ length: 501 }, (_, index) => ({
          connectionId: TEST_CONNECTION_ID,
          name: `queue-${index}`,
          state: 'confirmed' as const,
          lastDiscoveredAt: now,
          createdAt: now,
          updatedAt: now,
        }))
      )
      const asked = mockRedis((command) =>
        ['zrange', 'hmget', 'lrange'].includes(command) ? [] : 1
      )
      expect(await getSuggestions()).toEqual({ ...UNKNOWN, hasSchedules: true })
      expect(new Set(asked.map(([, key]) => key.split(':')[1])).size).toBe(500)
    })

    it('does not measure half of the queues while they are still being discovered', async () => {
      await seedDiscoveredQueue('a-first')
      const asked = mockRedis((command) =>
        ['zrange', 'hmget', 'lrange'].includes(command) ? [] : 1
      )
      let finish = () => {}
      const running = new Promise<void>((resolve) => {
        finish = resolve
      })
      const realDiscovery = { ...(await import('../lib/queue-discovery')) }
      mock.module('../lib/queue-discovery', () => ({
        ...realDiscovery,
        waitForQueueDiscovery: () => running,
      }))
      try {
        const answer = getSuggestions()
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(asked).toEqual([])
        await seedDiscoveredQueue('b-second')
        finish()
        expect(await answer).toMatchObject({ mostWaiting: expect.any(Number) })
        expect(new Set(asked.map(([, key]) => key.split(':')[1])).size).toBe(2)
      } finally {
        mock.module('../lib/queue-discovery', () => realDiscovery)
      }
    })

    it('does not ask Redis without queues', async () => {
      const asked = mockRedis(() => 0)
      expect(await getSuggestions()).toEqual(UNKNOWN)
      expect(asked).toEqual([])
    })

    it('answers that it does not know when Redis fails or hangs', async () => {
      await seedDiscoveredQueue('a-first')
      const mockExec = (exec: () => Promise<unknown>) => {
        const chain = new Proxy({}, { get: (_, name) => (name === 'exec' ? exec : () => chain) })
        mock.module('../lib/redis', () => ({
          ...realRedisModule,
          getRedis: async () => ({ pipeline: () => chain }),
        }))
      }
      mockExec(async () => {
        throw new Error('ECONNREFUSED redis://:secret@host')
      })
      expect(await getSuggestions()).toEqual(UNKNOWN)

      // Its commands stay in memory until it answers, so nobody may add more meanwhile.
      const running: Array<(replies: unknown[]) => void> = []
      mockExec(() => new Promise((resolve) => running.push(resolve)))
      const answers = await Promise.all([1, 2, 3].map(() => getSuggestions()))
      expect(answers).toEqual([UNKNOWN, UNKNOWN, UNKNOWN])
      const askedAgainAt = Date.now()
      expect(await getSuggestions()).toEqual(UNKNOWN)
      expect(Date.now() - askedAgainAt).toBeLessThan(1_000)
      expect(running).toHaveLength(1)

      // Another connection string is another user, with other permissions.
      const other = getSuggestions('redis://other:secret@localhost:6379')
      while (running.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
      running[1]([])
      expect(await other).toMatchObject({ hasSchedules: null, mostWaiting: null })

      // Once it has answered, the connection is read again.
      running[0]([])
      await new Promise((resolve) => setTimeout(resolve, 20))
      const next = getSuggestions()
      while (running.length < 3) await new Promise((resolve) => setTimeout(resolve, 5))
      running[2]([])
      await next
    })

    it('leaves reads for others when one organization has a Redis that hangs', async () => {
      await seedDiscoveredQueue('a-first')
      const running: Array<(replies: unknown[]) => void> = []
      const exec = () => new Promise((resolve) => running.push(resolve))
      const chain = new Proxy({}, { get: (_, name) => (name === 'exec' ? exec : () => chain) })
      mock.module('../lib/redis', () => ({
        ...realRedisModule,
        getRedis: async () => ({ pipeline: () => chain }),
      }))
      const until = async (count: number) => {
        while (running.length < count) await new Promise((resolve) => setTimeout(resolve, 5))
      }
      const ask = async (organizationId: string, prefix: string) => {
        const app = await createAlertsRouteApp({ organizationId, prefix })
        return (await app.request('/suggestions')).json()
      }
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      const answers: Array<Promise<unknown>> = []
      try {
        // Each prefix is a read of its own.
        answers.push(ask('org-0', 'p0'), ask('org-0', 'p1'))
        await until(2)
        for (const prefix of ['p2', 'p3', 'p4']) {
          expect(await ask('org-0', prefix)).toEqual(UNKNOWN)
        }
        expect(running).toHaveLength(2)
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn.mock.calls[0][0]).toContain('organization org-0 (2)')

        // Others still get theirs, up to the limit for all.
        for (let index = 1; index < 10; index += 1) {
          answers.push(ask(`org-${index}`, 'p0'), ask(`org-${index}`, 'p1'))
        }
        await until(20)
        for (const prefix of ['p0', 'p1']) expect(await ask('org-10', prefix)).toEqual(UNKNOWN)
        expect(running).toHaveLength(20)
        expect(warn).toHaveBeenCalledTimes(2)
        expect(warn.mock.calls[1][0]).toContain('all organizations (20)')

        // A read that ends makes room.
        running[0]([])
        await answers[0]
        answers.push(ask('org-0', 'p2'))
        await until(21)
      } finally {
        for (const answer of running) answer([])
        await Promise.all(answers)
        warn.mockRestore()
      }
    })
  })
})
