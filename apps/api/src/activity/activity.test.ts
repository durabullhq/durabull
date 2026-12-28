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
import { BILLING_CATALOG_VERSION, PLANS } from '@durabull/billing'
import {
  activityRepository,
  alertRuleRepository,
  and,
  authSchema,
  billingRepository,
  closeDb,
  eq,
  getDb,
  invitation,
  linearIntegrationRepository,
  linearOauthStateRepository,
  mcpAuditEvent,
  mcpPolicyRepository,
  member,
  organization,
  organizationActivity,
  redisConnectionRepository,
  user,
  uuidv7,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { MCP_WRITE_TOOL_NAMES } from '@durabull/mcp'
import { setBillingConfigForTests } from '../billing/config'
import { invalidateEntitlementCache } from '../billing/entitlements'
import { drainBackgroundTasks, setBackgroundOwner } from '../lib/background-tasks'
import * as realRedis from '../lib/redis'
import {
  describeMcpChange,
  unwrittenMcpAuditEvents,
  writeMcpAuditEventNonBlocking,
} from '../mcp/audit/mcp-audit'
import {
  ACTIVITY_ACTIONS,
  ACTIVITY_CATEGORIES,
  activityLabel,
  entriesPerHour,
  FREQUENT_ENTRIES_PER_HOUR,
  MCP_TOOL_ACTIONS,
  RECORDED_AUTH_ACTIONS,
  RECORDED_ROUTES,
  ROUTINE_ENTRIES_PER_HOUR,
  UNRECORDED_AUTH_ACTIONS,
  UNRECORDED_ROUTES,
} from './catalog'
import { csvCell } from './csv'
import { changedFields } from './middleware'
import {
  type ActivityInput,
  noteLostActivity,
  recordActivity,
  resetActivityRecorderForTests,
  unwrittenActivity,
} from './recorder'
import { getActivityRetentionDays, pruneActivity } from './retention'

/** What a queue does in these tests, instead of a Redis server. */
const queue = {
  clean: async (_grace: number, _limit: number, _status: string): Promise<string[]> => [],
  pause: async () => {},
  getJob: async (_id: string): Promise<unknown> => null,
  getJobs: async (): Promise<unknown[]> => [],
}
const realRedisModule = { ...realRedis }
mock.module('../lib/redis', () => ({ ...realRedisModule, getQueue: async () => queue }))
const { createApiApp } = await import('../app')

const KEY = '0123456789abcdef'.repeat(4)
const ORG = 'org-acme'
const OTHER_ORG = 'org-other'
const SECRET_URL = 'redis://user:hunter2@127.0.0.1:1'
const DAY_MS = 24 * 60 * 60 * 1000
const mutableEnv = env as Record<string, unknown>
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR

let dir = ''
let app: Awaited<ReturnType<typeof createApiApp>>['app']
const cookies: Record<string, string> = {}
const userIds: Record<string, string> = {}
let connectionId = ''
let foreignConnectionId = ''

async function call(as: string, method: string, path: string, body?: unknown) {
  const response = await app.request(path, {
    method,
    headers: {
      'content-type': 'application/json',
      origin: String(env.APP_BASE_URL),
      cookie: cookies[as] ?? '',
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  })
  const text = await response.text()
  await drainBackgroundTasks()
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted field by field
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, body: json, text, headers: response.headers }
}

async function stored(organizationId = ORG) {
  const db = await getDb()
  return db
    .select()
    .from(organizationActivity)
    .where(eq(organizationActivity.organizationId, organizationId))
    .orderBy(organizationActivity.id)
}

async function clear() {
  await drainBackgroundTasks()
  const db = await getDb()
  await db.delete(organizationActivity)
  await db.delete(mcpAuditEvent)
}

async function signUp(name: string, organizationId = ORG) {
  const response = await app.request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: String(env.APP_BASE_URL) },
    body: JSON.stringify({
      name,
      email: `${name}@example.com`,
      password: 'correct-horse-battery-staple',
    }),
  })
  expect(response.status).toBe(200)
  cookies[name] = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .filter((value) => !value.includes('session_data'))
    .join('; ')
  userIds[name] = ((await response.json()) as { user: { id: string } }).user.id
  await (await getDb())
    .update(authSchema.authSession)
    .set({ activeOrganizationId: organizationId })
    .where(eq(authSchema.authSession.userId, userIds[name]))
}

const entry = (values: Partial<ActivityInput> = {}): ActivityInput => ({
  organizationId: ORG,
  source: 'app',
  actor: { id: userIds.owner, name: 'owner' },
  action: 'queue.purged',
  ...values,
})

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'durabull-activity-'))
  process.env.DURABULL_PGLITE_DIR = dir
  delete process.env.DATABASE_URL
  mutableEnv.DATABASE_URL = undefined
  mutableEnv.DURABULL_AUTHLESS = false
  mutableEnv.DURABULL_ENV_CONNECTIONS = false
  mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = KEY
  mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = KEY
  await closeDb()
  setBillingConfigForTests({ enabled: false })
  app = (await createApiApp({ enableLogging: false })).app
  const db = await getDb()
  await db.insert(organization).values([
    { id: ORG, name: 'Acme', slug: 'acme' },
    { id: OTHER_ORG, name: 'Other', slug: 'other' },
  ])
  for (const name of ['owner', 'admin', 'member', 'viewer']) {
    await signUp(name)
    await db
      .insert(member)
      .values({ id: `m-${name}`, organizationId: ORG, userId: userIds[name], role: name })
  }
  await signUp('stranger', OTHER_ORG)
  await db.insert(member).values({
    id: 'm-stranger',
    organizationId: OTHER_ORG,
    userId: userIds.stranger,
    role: 'owner',
  })
  const connection = {
    url: SECRET_URL,
    environment: 'production' as const,
    isDefault: true,
    prefix: 'bull',
    allowSelfSignedCerts: false,
    enabled: true,
  }
  connectionId = (
    await redisConnectionRepository.create({
      ...connection,
      name: 'Production',
      organizationId: ORG,
    })
  ).id
  foreignConnectionId = (
    await redisConnectionRepository.create({
      ...connection,
      name: 'Foreign',
      organizationId: OTHER_ORG,
    })
  ).id
})

beforeEach(async () => {
  resetActivityRecorderForTests()
  await clear()
})

afterAll(async () => {
  mock.module('../lib/redis', () => realRedisModule)
  setBillingConfigForTests(null)
  await closeDb()
  Object.assign(mutableEnv, original)
  if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
  else delete process.env.DURABULL_PGLITE_DIR
  await rm(dir, { recursive: true, force: true })
})

describe('what is recorded', () => {
  it('has a decision for every route that can change something', () => {
    // The same reading of the live route table as in viewer-permissions.test.ts.
    const live = new Set(
      app.routes
        .filter((route) => !['GET', 'HEAD', 'OPTIONS'].includes(route.method))
        // Middleware takes `next`; an endpoint for every method does not.
        .filter((route) => route.method !== 'ALL' || route.handler.length < 2)
        .map((route) => `${route.method} ${route.path}`)
    )
    // Not the signed-in API. Slack buttons record themselves, Stripe through "Plan changed".
    const otherAuthentication = [
      'ALL /api/auth/*',
      'ALL /ingest/*',
      'ALL /mcp',
      'POST /api/telemetry/collect',
      'POST /api/telemetry/events',
      'POST /api/email/unsubscribe',
      'POST /api/billing/webhook',
      'POST /api/slack/events',
      'POST /api/slack/commands',
      'POST /api/slack/interactions',
    ]
    expect([...live].sort()).toEqual(
      [...Object.keys(RECORDED_ROUTES), ...UNRECORDED_ROUTES, ...otherAuthentication].sort()
    )
  })

  it('records the changes of a private connection without its token', async () => {
    mutableEnv.DURABULL_CONNECTOR_ENABLED = true
    const withoutConnectors = app
    try {
      // The switch is read when the app is created.
      app = (await createApiApp({ enableLogging: false })).app
      const created = await call('owner', 'POST', '/api/connectors', { name: 'Private' })
      expect(created.status).toBe(201)
      const { id } = created.body.connection
      const path = `/api/connectors/${id}`
      const rotated = await call('owner', 'POST', `${path}/rotate`)
      expect((await call('member', 'POST', `${path}/revoke`)).status).toBe(403)
      expect((await call('viewer', 'POST', `${path}/revoke`)).status).toBe(403)
      expect((await call('owner', 'POST', `${path}/revoke`)).status).toBe(200)
      // Looking at it is no change, and there is no Redis URL to see.
      expect((await call('owner', 'POST', `${path}/check`)).status).toBe(200)
      expect((await call('owner', 'GET', `/api/connections/${id}`)).body.connection.url).toBeNull()

      const entries = await stored()
      expect(
        entries.map((row) => [row.actorName, row.action, row.outcome, row.connectionId])
      ).toEqual([
        ['owner', 'connection.created', 'success', id],
        ['owner', 'connection.connector_token_created', 'success', id],
        ['member', 'connection.connector_token_revoked', 'refused', id],
        ['viewer', 'connection.connector_token_revoked', 'refused', id],
        ['owner', 'connection.connector_token_revoked', 'success', id],
      ])
      const log = JSON.stringify(entries)
      for (const { token } of [created.body, rotated.body]) {
        expect(token).toStartWith('dbrc_')
        expect(log).not.toContain(token.slice(token.lastIndexOf('_') + 1))
      }
      expect(activityLabel('connection.connector_token_revoked', 'refused')).toBe(
        'Tried to revoke connector token'
      )
    } finally {
      app = withoutConnectors
      mutableEnv.DURABULL_CONNECTOR_ENABLED = original.DURABULL_CONNECTOR_ENABLED
    }
  })

  it('has a decision for every organization endpoint of Better Auth', async () => {
    const { getAuth } = await import('../lib/auth')
    const endpoints = Object.values((await getAuth()).api)
      .map((endpoint) => endpoint as unknown as { path?: string; options?: { method?: unknown } })
      .filter(({ path, options }) => {
        const methods = [options?.method].flat()
        return path?.startsWith('/organization/') && methods.includes('POST')
      })
      .map(({ path }) => path?.replace('/organization/', '') ?? '')
    expect([...new Set(endpoints)].sort()).toEqual(
      [...Object.keys(RECORDED_AUTH_ACTIONS), ...UNRECORDED_AUTH_ACTIONS].sort()
    )
  })

  it('lists exactly the MCP tools that change something', () => {
    expect(Object.keys(MCP_TOOL_ACTIONS).sort()).toEqual([...MCP_WRITE_TOOL_NAMES].sort())
  })

  it('names only the arguments an MCP tool uses, not extra ones', () => {
    const caller = { clientId: null, organizationId: ORG }
    const all = { queueName: 'q', jobId: 'j', eventId: 'e', ruleId: 'r' }
    const named = Object.keys(MCP_TOOL_ACTIONS).map((tool) => {
      const change = describeMcpChange(tool, all, caller)
      return [tool, change?.queueName, change?.targetId]
    })
    expect(named).toEqual([
      ['retry_job', 'q', 'j'],
      ['promote_job', 'q', 'j'],
      ['pause_queue', 'q', null],
      ['resume_queue', 'q', null],
      ['resolve_alert_event', null, 'e'],
      ['acknowledge_alert_event', null, 'e'],
      ['unacknowledge_alert_event', null, 'e'],
      ['snooze_alert_rule', null, 'r'],
      ['unsnooze_alert_rule', null, 'r'],
    ])
  })

  it('never words a refused or failed action as if it had happened', () => {
    const unchanged = Object.entries(ACTIVITY_ACTIONS).filter(([action, { label }]) => {
      expect(activityLabel(action, 'success')).toBe(label)
      const refused = activityLabel(action, 'refused')
      expect(activityLabel(action, 'failed')).toBe(refused)
      return !refused.startsWith('Tried to ')
    })
    // Durabull reports these itself, and none of them is an attempt.
    expect(unchanged.map(([action]) => action)).toEqual([
      'connection.suspended',
      'billing.plan_changed',
      'activity.limited',
      'activity.lost',
    ])
    expect(activityLabel('queue.paused', 'refused')).toBe('Tried to pause queue')
    expect(activityLabel('team.member_left', 'failed')).toBe('Tried to leave the organization')
    expect(activityLabel('future.action', 'refused')).toBe('Tried: future.action')
  })

  it('words refused actions the same on the page, in the export and when only counted', async () => {
    for (let i = 0; i < ROUTINE_ENTRIES_PER_HOUR + 1; i++) {
      recordActivity(entry({ action: 'queue.paused', outcome: 'refused' }))
      if (i % 50 === 0) await drainBackgroundTasks()
    }
    await drainBackgroundTasks()
    const { entries } = (await call('owner', 'GET', '/api/activity')).body
    expect(entries[0]).toMatchObject({
      action: 'activity.limited',
      outcome: 'refused',
      targetName: 'Tried to pause queue',
      count: 1,
    })
    expect(entries[1]).toMatchObject({ action: 'queue.paused', label: 'Tried to pause queue' })
    const file = (await call('owner', 'GET', '/api/activity/export')).text
    expect(file).toContain('"Tried to pause queue","refused"')
    expect(file).not.toContain('Paused queue')
  })

  it('can filter by every action except those about the log itself', () => {
    const prefixes = Object.values(ACTIVITY_CATEGORIES).flatMap(({ prefixes }) => [...prefixes])
    const uncovered = Object.keys(ACTIVITY_ACTIONS).filter(
      (action) => !prefixes.some((prefix) => action.startsWith(prefix))
    )
    expect(uncovered).toEqual([
      'activity.exported',
      'activity.limited',
      'activity.lost',
      'other.changed',
    ])
  })

  it('answers who deleted a connection, also after the person and the connection are gone', async () => {
    const created = await call('admin', 'POST', '/api/connections', {
      name: 'Doomed',
      url: SECRET_URL,
    })
    expect(created.status).toBe(201)
    const { id } = created.body.connection
    expect((await call('admin', 'DELETE', `/api/connections/${id}`)).status).toBe(200)
    expect(await stored()).toMatchObject([
      { action: 'connection.created', connectionId: id, connectionName: 'Doomed' },
      {
        action: 'connection.deleted',
        outcome: 'success',
        source: 'app',
        actorId: userIds.admin,
        actorName: 'admin',
        connectionId: id,
        connectionName: 'Doomed',
      },
    ])
  })

  it('names changed settings without their values', async () => {
    const response = await call('owner', 'PATCH', `/api/connections/${connectionId}`, {
      name: 'Production',
      url: 'redis://user:correct-battery@127.0.0.1:2',
      environment: 'production',
    })
    expect(response.status).toBe(200)
    const rows = await stored()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'connection.updated', detail: { changed: ['url'] } })
    expect(JSON.stringify(rows)).not.toMatch(/redis:|hunter2|battery/)
  })

  it('writes one entry with a count for a bulk action', async () => {
    let left = 3
    queue.clean = async () => (left-- > 0 ? ['1', '2'] : [])
    const response = await call('member', 'POST', `/api/c/${connectionId}/queues/email/purge`, {
      confirmName: 'email',
      statuses: ['failed'],
    })
    expect(response.body).toMatchObject({ totalRemoved: 6 })
    expect(await stored()).toMatchObject([
      {
        action: 'queue.purged',
        outcome: 'success',
        actorName: 'member',
        connectionId,
        connectionName: 'Production',
        queueName: 'email',
        count: 6,
        detail: { statuses: ['failed'] },
      },
    ])
  })

  it('keeps what a purge removed before it failed', async () => {
    let calls = 0
    queue.clean = async () => {
      if (calls++ > 0) throw new Error('READONLY secret-payload')
      return ['1', '2']
    }
    const response = await call('member', 'POST', `/api/c/${connectionId}/queues/email/purge`, {
      confirmName: 'email',
      statuses: ['failed'],
    })
    expect(response.status).toBe(500)
    const rows = await stored()
    expect(rows).toMatchObject([{ action: 'queue.purged', outcome: 'failed', count: 2 }])
    expect(JSON.stringify(rows)).not.toContain('secret-payload')
  })

  it('never stores job data', async () => {
    const job = {
      name: 'send-email',
      getState: async () => 'failed',
      updateData: async () => {},
      retry: async () => {},
    }
    queue.getJob = async () => job
    const base = `/api/c/${connectionId}/queues/email/jobs/42`
    const data = { card: '4111-1111' }
    expect((await call('member', 'POST', `${base}/data`, { data })).status).toBe(200)
    expect((await call('member', 'POST', `${base}/retry`, { data })).status).toBe(200)
    const rows = await stored()
    expect(rows).toMatchObject([
      { action: 'job.data_updated', targetId: '42', targetName: 'send-email', detail: null },
      { action: 'job.retried', targetId: '42', detail: { changed: ['data'] } },
    ])
    expect(JSON.stringify(rows)).not.toContain('4111')
  })

  it('records refused attempts, but not typos or anonymous requests', async () => {
    expect((await call('viewer', 'POST', `/api/c/${connectionId}/queues/email/purge`)).status).toBe(
      403
    )
    expect((await call('member', 'DELETE', `/api/connections/${connectionId}`)).status).toBe(403)
    expect((await call('owner', 'POST', '/api/connections', { name: '' })).status).toBe(400)
    expect((await call('nobody', 'DELETE', `/api/connections/${connectionId}`)).status).toBe(403)
    expect(await stored()).toMatchObject([
      { action: 'queue.purged', outcome: 'refused', actorName: 'viewer', queueName: 'email' },
      {
        action: 'connection.deleted',
        outcome: 'refused',
        actorName: 'member',
        connectionId,
        // Looked up while writing: the refusal comes before the handler that knows it.
        connectionName: 'Production',
      },
    ])
  })

  it('never writes into, or names things from, another organization', async () => {
    const foreign = `/api/c/${foreignConnectionId}/queues/email/purge`
    expect((await call('owner', 'POST', foreign)).status).toBeGreaterThanOrEqual(400)
    expect((await call('member', 'DELETE', `/api/connections/${foreignConnectionId}`)).status).toBe(
      403
    )
    expect(await stored(OTHER_ORG)).toEqual([])
    const rows = await stored()
    expect(JSON.stringify(rows)).not.toContain('Foreign')
  })

  it('records opening a Redis URL once per person and connection', async () => {
    for (let i = 0; i < 3; i++) await call('admin', 'GET', `/api/connections/${connectionId}`)
    // A member gets no URL.
    await call('member', 'GET', `/api/connections/${connectionId}`)
    expect(await stored()).toMatchObject([
      { action: 'connection.url_viewed', actorName: 'admin', connectionName: 'Production' },
    ])
  })

  it('does not let a HEAD request use up the entry for opening a Redis URL', async () => {
    // Its own person, because an earlier view counts for ten minutes.
    const head = await app.request(`/api/connections/${connectionId}`, {
      method: 'HEAD',
      headers: { cookie: cookies.owner },
    })
    expect(head.status).toBe(200)
    const shown = await call('owner', 'GET', `/api/connections/${connectionId}`)
    expect(shown.body.connection.url).toContain('redis://')
    expect(await stored()).toMatchObject([
      { action: 'connection.url_viewed', actorName: 'owner', outcome: 'success' },
    ])
  })

  it('records a bulk action that only failed, whatever its answer', async () => {
    let id = 0
    queue.getJobs = async () => [
      {
        id: String(id++),
        retry: async () => {
          throw new Error('locked')
        },
      },
    ]
    const response = await call(
      'member',
      'POST',
      `/api/c/${connectionId}/queues/email/jobs/retry`,
      {
        statuses: ['failed'],
      }
    )
    queue.getJobs = async () => []
    expect(response.status).toBe(409)
    expect(await stored()).toMatchObject([
      { action: 'job.retried', outcome: 'failed', count: 0, detail: { failed: id } },
    ])
  })

  describe('when Linear sends the browser back', () => {
    const realFetch = globalThis.fetch
    beforeEach(async () => {
      mutableEnv.LINEAR_OAUTH_CLIENT_ID = 'client'
      mutableEnv.LINEAR_OAUTH_CLIENT_SECRET = 'secret'
      globalThis.fetch = (async (input: string | URL | Request) =>
        Response.json(
          String(input).includes('/oauth/')
            ? {
                access_token: 'lin-token',
                refresh_token: 'lin-refresh',
                token_type: 'Bearer',
                expires_in: 3600,
                scope: 'read',
              }
            : {
                data: {
                  viewer: { id: 'v', name: 'V' },
                  organization: { id: 'o', name: 'Acme Linear' },
                },
              }
        )) as typeof fetch
      await linearOauthStateRepository.create({
        organizationId: ORG,
        userId: userIds.owner,
        state: 'linear-state',
        redirectUri: 'https://app.example.com/callback',
        expiresAt: new Date(Date.now() + 60_000),
      })
    })
    afterEach(async () => {
      globalThis.fetch = realFetch
      await linearIntegrationRepository.delete(ORG)
    })
    const finish = (as: string) =>
      call(as, 'GET', '/api/alerts/integrations/linear/callback?code=c&state=linear-state')

    it('names who started it, also without a session', async () => {
      expect((await finish('nobody')).headers.get('location')).toContain('linear=connected')
      expect(await stored()).toMatchObject([
        {
          action: 'integration.linear_connected',
          actorId: userIds.owner,
          actorName: 'owner',
          targetName: 'Acme Linear',
        },
      ])
    })

    it('neither connects nor blames somebody else who is signed in', async () => {
      expect((await finish('viewer')).headers.get('location')).toContain('linear=error')
      expect(await linearIntegrationRepository.findByOrganization(ORG)).toBeNull()
      expect(await stored()).toEqual([])
    })
  })

  it('covers service accounts without their token', async () => {
    const created = await call('owner', 'POST', '/api/service-accounts', {
      name: 'CI bot',
      scopes: ['mcp:discover'],
    })
    const { id, token } = created.body
    const rotated = await call('owner', 'POST', `/api/service-accounts/${id}/rotate`, {})
    await call('owner', 'PATCH', `/api/service-accounts/${id}`, { disabled: true })
    await call('owner', 'DELETE', `/api/service-accounts/${id}`)
    const rows = await stored()
    expect(rows.map(({ action, targetId, targetName }) => [action, targetId, targetName])).toEqual([
      ['service_account.created', id, 'CI bot'],
      ['service_account.token_rotated', id, 'CI bot'],
      ['service_account.updated', id, 'CI bot'],
      ['service_account.deleted', id, 'CI bot'],
    ])
    expect(rows[2].detail).toEqual({ from: 'enabled', to: 'disabled' })
    expect(JSON.stringify(rows)).not.toContain(token)
    expect(JSON.stringify(rows)).not.toContain(rotated.body.token)
  })

  it('covers alert rules and never their webhook', async () => {
    const rules = `/api/c/${connectionId}/alerts/rules`
    const created = await call('member', 'POST', rules, {
      name: 'Backlog',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      notificationChannels: [],
    })
    expect(created.status).toBe(201)
    const { id } = created.body.rule
    await call('member', 'PATCH', `${rules}/${id}`, {
      name: 'Backlog',
      config: { count: 6, windowMinutes: 5 },
    })
    await call('member', 'POST', `${rules}/${id}/snooze`, { minutes: 60 })
    await call('member', 'DELETE', `${rules}/${id}`)
    const rows = await stored()
    expect(rows.map(({ action, targetId, targetName }) => [action, targetId, targetName])).toEqual([
      ['alert.rule_created', id, 'Backlog'],
      ['alert.rule_updated', id, 'Backlog'],
      ['alert.rule_snoozed', id, 'Backlog'],
      ['alert.rule_deleted', id, 'Backlog'],
    ])
    expect(rows[1].detail).toEqual({ changed: ['config'] })
    expect(await alertRuleRepository.countByConnection(connectionId, ORG)).toBe(0)
  })

  it('records a suggested rule once, not the retry that finds it', async () => {
    const rule = {
      name: 'Workers are gone',
      type: 'workers_missing',
      queueFilterMode: 'exclude',
      config: { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true },
      notificationChannels: [],
      onlyIfMissing: true,
    }
    const statuses = []
    for (const _ of [1, 2]) {
      const path = `/api/c/${connectionId}/alerts/rules`
      statuses.push((await call('member', 'POST', path, rule)).status)
    }
    expect(statuses).toEqual([201, 200])
    expect(await stored()).toMatchObject([
      { action: 'alert.rule_created', outcome: 'success', targetName: 'Workers are gone' },
    ])
  })

  it('covers PagerDuty destinations without their integration key', async () => {
    const destinations = '/api/alerts/destinations'
    const rules = `/api/c/${connectionId}/alerts/rules`
    const [first, second] = ['a1B2'.repeat(8), 'c3D4'.repeat(8)]
    const created = await call('owner', 'POST', destinations, {
      type: 'pagerduty',
      name: 'On call',
      routingKey: first,
      config: { region: 'eu' },
    })
    expect(created.status).toBe(201)
    const destinationId = created.body.destination.id
    const change = { name: 'On call', routingKey: second, config: { region: 'eu' } }
    const path = `${destinations}/${destinationId}`
    expect((await call('owner', 'PATCH', path, change)).status).toBe(200)
    expect((await call('member', 'PATCH', path, { routingKey: first })).status).toBe(403)

    const rule = {
      name: 'Workers',
      type: 'workers_missing',
      config: { onlyWhenWaiting: true, missingMinutes: 5, minWorkers: 1 },
    }
    const { id } = (await call('member', 'POST', rules, { ...rule, notificationChannels: [] })).body
      .rule
    const routed = { ...rule, notificationChannels: [{ type: 'destination', destinationId }] }
    // The second time nothing changes, although the server notes when the channel was added.
    for (const _ of [1, 2]) {
      expect((await call('member', 'PATCH', `${rules}/${id}`, routed)).status).toBe(200)
    }
    const rows = await stored()
    expect(rows.map(({ action, outcome, detail }) => [action, outcome, detail])).toEqual([
      ['alert.destination_created', 'success', null],
      ['alert.destination_updated', 'success', { changed: ['routingKey'] }],
      ['alert.destination_updated', 'refused', null],
      ['alert.rule_created', 'success', null],
      ['alert.rule_updated', 'success', { changed: ['notificationChannels'] }],
      ['alert.rule_updated', 'success', null],
    ])
    for (const key of [first, second]) expect(JSON.stringify(rows)).not.toContain(key.slice(-4))
  })

  it('names no setting when a rule is saved without a change', async () => {
    const rules = `/api/c/${connectionId}/alerts/rules`
    const rule = {
      name: 'Failure rate',
      type: 'failure_rate',
      config: { rate: 0.5, windowMinutes: 5, minSample: 10 },
    }
    const created = await call('member', 'POST', rules, { ...rule, notificationChannels: [] })
    expect(created.status).toBe(201)
    const path = `${rules}/${created.body.rule.id}`
    expect((await call('member', 'PATCH', path, rule)).status).toBe(200)
    const config = { ...rule.config, minSample: 20 }
    expect((await call('member', 'PATCH', path, { ...rule, config })).status).toBe(200)
    expect((await call('member', 'DELETE', path)).status).toBe(202)
    expect((await stored()).map((row) => row.detail)).toEqual([
      null,
      null,
      { changed: ['config'] },
      null,
    ])
  })

  it('compares settings without the order of keys, but with the order of a list', () => {
    const before = { config: { a: 1, b: { c: [1, 2], d: null } }, logo: null }
    expect(changedFields({ config: { b: { d: null, c: [1, 2] }, a: 1 } }, before)).toEqual([])
    expect(changedFields({ config: { a: 1, b: { c: [2, 1], d: null } } }, before)).toEqual([
      'config',
    ])
    expect(changedFields({ logo: null, missing: null, skipped: undefined }, before)).toEqual([])
    expect(changedFields({ logo: '', missing: false }, before)).toEqual(['logo', 'missing'])
  })
})

describe('team changes', () => {
  const auth = (as: string, action: string, body: unknown) =>
    call(as, 'POST', `/api/auth/organization/${action}`, body)

  it('records invitations, roles, removals and settings', async () => {
    const db = await getDb()
    await signUp('temp')
    await db
      .insert(member)
      .values({ id: 'm-temp', organizationId: ORG, userId: userIds.temp, role: 'member' })

    const invited = await auth('owner', 'invite-member', {
      email: 'new@example.com',
      role: 'member',
      organizationId: ORG,
    })
    expect(invited.status).toBe(200)
    expect(
      (await auth('owner', 'cancel-invitation', { invitationId: invited.body.id })).status
    ).toBe(200)
    expect(
      (
        await auth('owner', 'update-member-role', {
          memberId: 'm-temp',
          role: 'admin',
          organizationId: ORG,
        })
      ).status
    ).toBe(200)
    expect(
      (
        await auth('owner', 'remove-member', {
          memberIdOrEmail: 'temp@example.com',
          organizationId: ORG,
        })
      ).status
    ).toBe(200)
    expect(
      (await auth('owner', 'update', { organizationId: ORG, data: { name: 'Acme 2', evil: 'x' } }))
        .status
    ).toBe(200)

    const rows = await stored()
    expect(
      rows.map(({ action, targetName, detail, actorName }) => ({
        action,
        targetName,
        detail,
        actorName,
      }))
    ).toEqual([
      {
        action: 'team.member_invited',
        targetName: 'new@example.com',
        detail: { to: 'member' },
        actorName: 'owner',
      },
      {
        action: 'team.invitation_cancelled',
        targetName: 'new@example.com',
        detail: { from: 'member' },
        actorName: 'owner',
      },
      {
        action: 'team.role_changed',
        targetName: 'temp',
        detail: { from: 'member', to: 'admin' },
        actorName: 'owner',
      },
      {
        action: 'team.member_removed',
        targetName: 'temp',
        detail: { from: 'admin' },
        actorName: 'owner',
      },
      {
        action: 'team.organization_updated',
        targetName: null,
        detail: { changed: ['name'] },
        actorName: 'owner',
      },
    ])
  })

  describe('with fields Better Auth ignores', () => {
    // Someone who runs Acme and a second organization of their own.
    beforeAll(async () => {
      const db = await getDb()
      await db
        .insert(member)
        .values([
          { id: 'm-admin-other', organizationId: OTHER_ORG, userId: userIds.admin, role: 'owner' },
        ])
      const pending = {
        email: 'someone@example.com',
        role: 'member',
        status: 'pending' as const,
        expiresAt: new Date(Date.now() + DAY_MS),
      }
      await db.insert(invitation).values([
        { ...pending, id: 'inv-other', organizationId: OTHER_ORG, inviterId: userIds.admin },
        { ...pending, id: 'inv-acme', organizationId: ORG, inviterId: userIds.owner },
      ])
    })
    afterAll(async () => {
      const db = await getDb()
      await db.delete(member).where(eq(member.id, 'm-admin-other'))
      await db.delete(invitation)
    })

    it('keeps a change in the log of the organization it changed', async () => {
      const db = await getDb()
      await signUp('target')
      await db
        .insert(member)
        .values({ id: 'm-target', organizationId: ORG, userId: userIds.target, role: 'member' })
      const decoys = { invitationId: 'inv-other', organizationSlug: 'other' }
      const invite = {
        ...decoys,
        memberId: 'm-admin-other',
        memberIdOrEmail: 'm-admin-other',
        email: 'hidden@example.com',
        role: 'member',
      }
      const change = { ...decoys, memberIdOrEmail: 'm-admin-other', memberId: 'm-target' }
      const remove = { ...decoys, memberId: 'm-admin-other', memberIdOrEmail: 'm-target' }
      // Named outright, and as the active organization. An empty id counts as none.
      for (const [action, body] of [
        ['invite-member', { ...invite, organizationId: ORG }],
        ['update-member-role?organizationId=org-other', { ...change, role: 'viewer' }],
        ['remove-member', { ...remove, organizationId: '' }],
      ] as const) {
        expect([action, (await auth('admin', action, body)).status]).toEqual([action, 200])
      }
      const rows = await stored()
      expect(rows.map((row) => [row.action, row.targetName])).toEqual([
        ['team.member_invited', 'hidden@example.com'],
        ['team.role_changed', 'target'],
        ['team.member_removed', 'target'],
      ])
      expect(await stored(OTHER_ORG)).toEqual([])
    })

    it('does not let an outsider write into an organization they only name', async () => {
      const decoys = { invitationId: 'inv-acme', memberId: 'm-viewer', memberIdOrEmail: 'm-viewer' }
      for (const [action, body] of [
        ['invite-member', { email: 'fake@example.com', role: 'member' }],
        ['update', { data: { name: 'Other' } }],
      ] as const) {
        const response = await auth('stranger', action, { ...decoys, ...body })
        expect([action, response.status]).toEqual([action, 200])
      }
      expect(await stored()).toEqual([])
      expect((await stored(OTHER_ORG)).map((row) => row.action)).toEqual([
        'team.member_invited',
        'team.organization_updated',
      ])
    })

    it('names nobody from another organization in a refused change', async () => {
      const change = { memberId: 'm-viewer', role: 'member' }
      expect((await auth('stranger', 'update-member-role', change)).status).toBe(403)
      expect(await stored()).toEqual([])
      expect(await stored(OTHER_ORG)).toMatchObject([
        { action: 'team.role_changed', outcome: 'refused', targetId: null, targetName: null },
      ])
    })
  })

  it('logs no names or addresses when the database fails', async () => {
    const failure = Object.assign(new Error('Failed query: params: secret@example.com'), {
      code: '57014',
    })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const write = spyOn(mcpPolicyRepository, 'createAuditEvents').mockRejectedValue(failure)
    const db = await getDb()
    const select = db.select.bind(db) as () => { from: (table: unknown) => unknown }
    const find = spyOn(db, 'select').mockImplementation((() => ({
      from: (table: unknown) => {
        if (table === invitation) throw failure
        return select().from(table)
      },
    })) as unknown as typeof db.select)
    await auth('owner', 'cancel-invitation', { invitationId: 'inv-none' })
    find.mockRestore()
    writeMcpAuditEventNonBlocking({
      correlationId: 'c',
      principalType: 'delegated_user',
      principalId: 'p',
      toolName: 'pause_queue',
      requiredScopes: [],
      granted: true,
    })
    await drainBackgroundTasks()
    write.mockRestore()
    const ours = log.mock.calls.filter(([first]) => /^\[(activity|mcp-audit)\]/.test(String(first)))
    log.mockRestore()
    expect(ours).toHaveLength(2)
    for (const line of ours) {
      expect(line.every((part) => typeof part === 'string')).toBe(true)
      expect(line.join(' ')).toContain('57014')
      expect(line.join(' ')).not.toContain('secret@')
    }
  })

  it('records a refused role change, and nothing from an outsider', async () => {
    const change = { memberId: 'm-viewer', role: 'admin', organizationId: ORG }
    expect((await auth('member', 'update-member-role', change)).status).toBeGreaterThanOrEqual(400)
    expect((await auth('stranger', 'update-member-role', change)).status).toBeGreaterThanOrEqual(
      400
    )
    expect(await stored()).toMatchObject([
      {
        action: 'team.role_changed',
        outcome: 'refused',
        actorName: 'member',
        targetName: 'viewer',
      },
    ])
    expect(await stored(OTHER_ORG)).toEqual([])
  })

  it('records who joined, and an organization’s own creation', async () => {
    const db = await getDb()
    await signUp('joiner', OTHER_ORG)
    await db.insert(invitation).values({
      id: 'inv-joiner',
      organizationId: ORG,
      email: 'joiner@example.com',
      role: 'viewer',
      status: 'pending',
      expiresAt: new Date(Date.now() + DAY_MS),
      inviterId: userIds.owner,
    })
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, userIds.joiner))
    expect((await auth('joiner', 'accept-invitation', { invitationId: 'inv-joiner' })).status).toBe(
      200
    )
    expect(await stored()).toMatchObject([
      { action: 'team.invitation_accepted', actorName: 'joiner', detail: { from: 'viewer' } },
    ])
    const created = await auth('joiner', 'create', { name: 'Mine', slug: 'mine' })
    expect(created.status).toBe(200)
    expect(await stored(created.body.id)).toMatchObject([
      { action: 'team.organization_created', actorName: 'joiner' },
    ])
    await db
      .delete(member)
      .where(and(eq(member.userId, userIds.joiner), eq(member.organizationId, ORG)))
  })
})

describe('the recorder', () => {
  it('does not fail, slow down or hide an action when the log cannot be written', async () => {
    const write = spyOn(activityRepository, 'record').mockRejectedValue(new Error('disk full'))
    const count = spyOn(activityRepository, 'addToCounts').mockRejectedValue(new Error('disk full'))
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      queue.pause = async () => {}
      const started = Date.now()
      const response = await app.request(`/api/c/${connectionId}/queues/email/pause`, {
        method: 'POST',
        headers: { cookie: cookies.member },
      })
      expect(response.status).toBe(200)
      // Answered before the second attempt, which comes a second later.
      expect(Date.now() - started).toBeLessThan(900)
      await drainBackgroundTasks()
      expect(write).toHaveBeenCalledTimes(2)
      // Not written, but still known.
      expect(unwrittenActivity()).toBe(1)
    } finally {
      write.mockRestore()
      count.mockRestore()
      log.mockRestore()
    }
    recordActivity(entry())
    await drainBackgroundTasks()
    expect(await stored()).toMatchObject([
      { action: 'activity.lost', source: 'system', count: 1 },
      { action: 'queue.purged' },
    ])
    expect(unwrittenActivity()).toBe(0)
  })

  it('bounds waiting writes and counts the rest', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const record = activityRepository.record.bind(activityRepository)
    const write = spyOn(activityRepository, 'record').mockImplementation(async (values) => {
      await gate
      return record(values)
    })
    for (let i = 0; i < 350; i++) recordActivity(entry())
    release()
    await drainBackgroundTasks()
    write.mockRestore()
    const rows = await stored()
    expect(rows.filter((row) => row.action === 'queue.purged')).toHaveLength(300)
    const lost = rows.filter((row) => row.action === 'activity.lost')
    expect(lost.reduce((sum, row) => sum + (row.count ?? 0), 0)).toBe(50)
  })

  it('leaves most of the connection pool to the product while the log is stuck', async () => {
    let running = 0
    let most = 0
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const stuck = async () => {
      most = Math.max(most, ++running)
      await gate
      running--
    }
    const record = spyOn(activityRepository, 'record').mockImplementation(stuck)
    const count = spyOn(activityRepository, 'addToCounts').mockImplementation(stuck)
    const audit = spyOn(mcpPolicyRepository, 'createAuditEvents').mockImplementation(stuck)
    for (let i = 0; i < 1_000; i++) {
      recordActivity(entry({ action: i % 2 ? 'job.retried' : 'queue.purged' }))
      mcpCall({ organizationId: `org-${i % 5}` })
    }
    const drained = drainBackgroundTasks()
    await new Promise((resolve) => setTimeout(resolve, 20))
    release()
    await drained
    record.mockRestore()
    count.mockRestore()
    audit.mockRestore()
    expect(most).toBe(4)
  })

  it('never folds away what destroys something or concerns people, secrets or money', () => {
    const limited = Object.keys(ACTIVITY_ACTIONS).filter(
      (action) => entriesPerHour(action as keyof typeof ACTIVITY_ACTIONS, false) !== null
    )
    expect(limited).toEqual([
      'queue.paused',
      'queue.resumed',
      'queue.flow_controls_updated',
      'queue.rate_limit_cleared',
      'job.added',
      'job.retried',
      'job.promoted',
      'job.data_updated',
      'scheduler.created',
      'scheduler.updated',
      'alert.rule_created',
      'alert.rule_updated',
      'alert.rule_snoozed',
      'alert.rule_unsnoozed',
      'alert.incident_acknowledged',
      'alert.incident_unacknowledged',
      'alert.incident_resolved',
      'alert.delivery_retried',
    ])
  })

  describe('when an organization is deleted while counts are written', () => {
    const others = ['count-1', 'count-2', 'count-3', 'count-4']
    beforeAll(async () => {
      const db = await getDb()
      await db.insert(organization).values(others.map((id) => ({ id, name: id, slug: id })))
    })
    afterAll(async () => {
      const db = await getDb()
      for (const id of others) await db.delete(organization).where(eq(organization.id, id))
    })
    const lose = () => {
      for (const id of ['count-1', 'gone', 'count-2', 'count-3', 'count-4']) {
        for (let i = 0; i < 10; i++) noteLostActivity(id)
      }
    }
    const disconnected = () => Object.assign(new Error('read'), { code: 'ECONNRESET' })

    it('keeps every other count when the connection then fails once', async () => {
      const addToCounts = activityRepository.addToCounts.bind(activityRepository)
      let failures = 0
      const write = spyOn(activityRepository, 'addToCounts').mockImplementation(async (rows) => {
        if (rows.length === 1 && rows[0]?.organizationId === 'count-2' && failures++ === 0) {
          throw disconnected()
        }
        return addToCounts(rows)
      })
      const log = spyOn(console, 'error').mockImplementation(() => {})
      lose()
      expect(unwrittenActivity()).toBe(50)
      await drainBackgroundTasks()
      write.mockRestore()
      log.mockRestore()
      for (const id of others)
        expect([id, total(await stored(id), 'activity.lost')]).toEqual([id, 10])
      expect(unwrittenActivity()).toBe(0)
    })

    it('waits for a database that is down once per attempt, not once per count', async () => {
      const refused = Object.assign(new Error('insert'), { code: '23503' })
      let calls = 0
      const write = spyOn(activityRepository, 'addToCounts').mockImplementation(async (rows) => {
        calls++
        if (rows.length > 1) throw refused
        await new Promise((resolve) => setTimeout(resolve, 50))
        throw disconnected()
      })
      const log = spyOn(console, 'error').mockImplementation(() => {})
      lose()
      await drainBackgroundTasks()
      write.mockRestore()
      log.mockRestore()
      // A shutdown makes two attempts: the whole batch and one count each time.
      expect(calls).toBe(4)
      expect(unwrittenActivity()).toBe(50)
    })
  })

  it('finishes writes on a normal shutdown', async () => {
    recordActivity(entry())
    await drainBackgroundTasks()
    expect(await stored()).toHaveLength(1)
  })

  it('counts routine actions above the hourly limit, and lists destructive ones always', async () => {
    const extra = 25
    for (let i = 0; i < ROUTINE_ENTRIES_PER_HOUR + extra; i++) {
      recordActivity(entry({ action: 'job.retried', targetId: String(i) }))
      if (i % 50 === 0) await drainBackgroundTasks()
    }
    recordActivity(entry({ action: 'queue.purged' }))
    // Somebody else has a budget of their own.
    recordActivity(entry({ action: 'job.retried', actor: { id: 'u2', name: 'Other' } }))
    await drainBackgroundTasks()
    const rows = await stored()
    expect(rows).toHaveLength(ROUTINE_ENTRIES_PER_HOUR + 3)
    expect(rows.find((row) => row.action === 'activity.limited')).toMatchObject({
      count: extra,
      actorName: 'owner',
      targetName: 'Retried jobs',
    })
    expect(rows.some((row) => row.action === 'queue.purged')).toBe(true)
  })

  it('bounds and cleans names', async () => {
    recordActivity(entry({ queueName: `a\u0000\n${'😀'.repeat(300)}`, targetName: '   ' }))
    await drainBackgroundTasks()
    const [row] = await stored()
    expect([...(row.queueName ?? '')]).toHaveLength(200)
    expect(row.queueName?.startsWith('a 😀')).toBe(true)
    expect(row.queueName?.endsWith('…')).toBe(true)
    expect(row.targetName).toBeNull()
  })

  it('stays quiet about an organization that no longer exists', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    recordActivity(entry({ organizationId: 'gone' }))
    await drainBackgroundTasks()
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('records nothing without accounts', async () => {
    mutableEnv.DURABULL_AUTHLESS = true
    recordActivity(entry())
    noteLostActivity(ORG)
    mutableEnv.DURABULL_AUTHLESS = false
    await drainBackgroundTasks()
    expect(await stored()).toEqual([])
  })
})

/** Makes every insert into the two log tables take this long, like a slow or distant database. */
async function slowInserts(ms: number) {
  const db = await getDb()
  const insert = db.insert.bind(db) as unknown as (table: unknown) => {
    values: (values: unknown) => { then: (...args: unknown[]) => unknown }
  }
  let statements = 0
  let running = 0
  let most = 0
  const spy = spyOn(db, 'insert').mockImplementation(((table: unknown) => {
    const builder = insert(table)
    if (table !== organizationActivity && table !== mcpAuditEvent) return builder
    const values = builder.values.bind(builder)
    builder.values = (rows) => {
      const query = values(rows)
      const run = query.then.bind(query)
      // biome-ignore lint/suspicious/noThenProperty: a drizzle query runs when it is awaited
      query.then = (done, failed) => {
        statements++
        most = Math.max(most, ++running)
        return new Promise((resolve) => setTimeout(resolve, ms))
          .then(() => new Promise((resolve, reject) => run(resolve, reject)))
          .finally(() => running--)
          .then(done as () => unknown, failed as () => unknown)
      }
      return query
    }
    return builder
  }) as unknown as typeof db.insert)
  return {
    statements: () => statements,
    most: () => most,
    restore: () => spy.mockRestore(),
  }
}

const mcpCall = (values: Partial<Parameters<typeof writeMcpAuditEventNonBlocking>[0]> = {}) =>
  writeMcpAuditEventNonBlocking({
    correlationId: 'c',
    principalType: 'delegated_user',
    principalId: userIds.owner,
    organizationId: ORG,
    toolName: 'get_queue',
    requiredScopes: [],
    granted: true,
    responseClass: 'success',
    ...values,
  })
const mcpChange = { oauthClientId: null, queueName: 'email', targetId: null, organizationId: ORG }
const total = (rows: Awaited<ReturnType<typeof stored>>, action: string) =>
  rows.filter((row) => row.action === action).reduce((sum, row) => sum + (row.count ?? 0), 0)

describe('the recorder under load', () => {
  it('accounts for every one of 600 requests with 50 open at a time', async () => {
    const slow = await slowInserts(40)
    let sent = 0
    const client = async () => {
      while (sent++ < 600) {
        const response = await app.request(`/api/c/${connectionId}/queues/email/pause`, {
          method: 'POST',
          headers: { cookie: cookies.member },
        })
        await response.text()
      }
    }
    await Promise.all(Array.from({ length: 50 }, client))
    await drainBackgroundTasks()
    slow.restore()
    const rows = await stored()
    expect(total(rows, 'activity.lost')).toBe(0)
    const listed = rows.filter((row) => row.action === 'queue.paused').length
    expect(listed + total(rows, 'activity.limited')).toBe(600)
    // Entries that wait together are written together.
    expect(slow.statements()).toBeLessThan(120)
  }, 60_000)

  it.each([
    ['of another organization', OTHER_ORG],
    ['of the same organization', ORG],
  ])('keeps a change although refused requests %s fill the queue', async (_name, noisy) => {
    const slow = await slowInserts(100)
    for (let i = 0; i < 1_500; i++) {
      recordActivity(
        entry({
          organizationId: noisy,
          outcome: 'refused',
          // Several people, each within their own hourly limit.
          actor: { id: `noisy-${i % 10}`, name: 'Noisy' },
        })
      )
    }
    recordActivity(entry({ queueName: 'important' }))
    await drainBackgroundTasks()
    slow.restore()
    const rows = await stored()
    expect(rows.filter((row) => row.queueName === 'important')).toHaveLength(1)
    // What found no place is counted, not lost.
    const noise = await stored(noisy)
    expect(total(noise, 'activity.lost')).toBe(0)
    const listed = noise.filter(
      (row) => row.action === 'queue.purged' && row.outcome === 'refused'
    ).length
    expect(listed + total(noise, 'activity.limited')).toBe(1_500)
  })

  it('gives each organization its own share of the waiting places', async () => {
    const slow = await slowInserts(20)
    for (let i = 0; i < 2_000; i++) recordActivity(entry({ organizationId: OTHER_ORG }))
    recordActivity(entry())
    await drainBackgroundTasks()
    slow.restore()
    expect((await stored()).map((row) => row.action)).toEqual(['queue.purged'])
    const noisy = await stored(OTHER_ORG)
    const written = noisy.filter((row) => row.action === 'queue.purged').length
    expect(written).toBeGreaterThanOrEqual(200)
    expect(written + total(noisy, 'activity.lost')).toBe(2_000)
  })

  it('writes a full MCP audit queue within a shutdown on a slow database', async () => {
    const slow = await slowInserts(200)
    for (let i = 0; i < 1_000; i++) {
      const organizationId = `org-${i % 5}`
      const change = { ...mcpChange, organizationId }
      mcpCall({ organizationId, ...(i % 5 > 2 && { toolName: 'pause_queue', change }) })
    }
    expect(unwrittenMcpAuditEvents()).toBe(1_000)
    await drainBackgroundTasks(3_000)
    slow.restore()
    const rows = await (await getDb()).select().from(mcpAuditEvent)
    expect(rows).toHaveLength(1_000)
  })

  it('keeps an MCP change although reads fill the audit queue', async () => {
    const slow = await slowInserts(20)
    for (let i = 0; i < 3_000; i++)
      mcpCall({ principalId: `person-${i % 50}`, organizationId: i % 2 ? ORG : OTHER_ORG })
    mcpCall({ toolName: 'pause_queue', change: mcpChange })
    await drainBackgroundTasks()
    slow.restore()
    const { body } = await call('owner', 'GET', '/api/activity')
    expect(body.entries).toMatchObject([{ source: 'mcp', action: 'queue.paused' }])
  })

  it('still lists a purge and a removal by someone who paused 2,000 queues', async () => {
    for (let i = 0; i < FREQUENT_ENTRIES_PER_HOUR + 100; i++) {
      recordActivity(entry({ action: 'queue.paused' }))
      if (i % 100 === 0) await drainBackgroundTasks()
    }
    for (const action of ['queue.purged', 'team.member_removed'] as const) {
      recordActivity(entry({ action, targetName: 'last' }))
    }
    await drainBackgroundTasks()
    const rows = await stored()
    expect(rows.filter((row) => row.targetName === 'last').map((row) => row.action)).toEqual([
      'queue.purged',
      'team.member_removed',
    ])
    expect(total(rows, 'activity.limited')).toBe(100)
  }, 60_000)

  it('stores a small entry whatever the source hands it', async () => {
    const long = '😀'.repeat(20_000)
    const many = Array.from({ length: 10_000 }, (_, i) => `${i}-${long.slice(0, 200)}`)
    recordActivity(
      entry({
        source: 'slack',
        actor: { id: long, name: long },
        connectionId: long,
        connectionName: long,
        queueName: long,
        targetId: long,
        targetName: long,
        detail: { from: long, to: long, changed: many, statuses: many, failed: 3, unfinished: 4 },
      })
    )
    mcpCall({
      correlationId: long,
      toolName: long,
      connectionId: long,
      denialReason: long,
      requiredScopes: many,
      change: { ...mcpChange, queueName: long, targetId: long },
    })
    await drainBackgroundTasks()
    const [row] = await stored()
    expect(row.detail).toMatchObject({ failed: 3, unfinished: 4 })
    expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(4_500)
    const [audit] = await (await getDb()).select().from(mcpAuditEvent)
    expect(Buffer.byteLength(JSON.stringify(audit))).toBeLessThan(4_500)
  })
})

describe('the activity API', () => {
  it('is for owners and admins of the organization itself', async () => {
    recordActivity(entry())
    await drainBackgroundTasks()
    for (const path of ['/api/activity', '/api/activity/export']) {
      expect((await call('nobody', 'GET', path)).status).toBeGreaterThanOrEqual(401)
      for (const name of ['member', 'viewer']) {
        expect((await call(name, 'GET', path)).body).toMatchObject({ code: 'org_admin_required' })
      }
    }
    expect((await call('owner', 'GET', '/api/activity')).body.entries).toHaveLength(1)
    expect((await call('admin', 'GET', '/api/activity')).status).toBe(200)
    const other = await call('stranger', 'GET', '/api/activity')
    expect(other.body.entries).toEqual([])
    expect((await call('stranger', 'GET', '/api/activity/export')).text).not.toContain('Purged')
  })

  it('lists MCP changes next to the rest, from one place', async () => {
    const audit = {
      correlationId: 'c1',
      principalType: 'delegated_user' as const,
      principalId: userIds.member,
      connectionId,
      requiredScopes: [],
      granted: true,
      responseClass: 'success',
    }
    const change = { oauthClientId: null, queueName: 'email', targetId: null }
    recordActivity(entry())
    await drainBackgroundTasks()
    const event = () => ({ ...audit, id: uuidv7(), createdAt: new Date() })
    await mcpPolicyRepository.createAuditEvents([
      { ...event(), toolName: 'pause_queue', change },
      // Reads stay out, and so does a connection of an organization the person is not in.
      { ...event(), toolName: 'get_queue' },
      {
        ...event(),
        toolName: 'pause_queue',
        connectionId: foreignConnectionId,
        granted: false,
        change,
      },
    ])
    const { entries } = (await call('owner', 'GET', '/api/activity')).body
    expect(entries).toMatchObject([
      {
        source: 'mcp',
        sourceLabel: 'MCP',
        action: 'queue.paused',
        label: 'Paused queue',
        actorName: 'member',
        connectionName: 'Production',
        queueName: 'email',
      },
      { source: 'app', action: 'queue.purged' },
    ])
    expect((await call('stranger', 'GET', '/api/activity')).body.entries).toEqual([])
    const queues = await call('owner', 'GET', '/api/activity?category=queue')
    expect(queues.body.entries).toHaveLength(2)
    const jobs = await call('owner', 'GET', '/api/activity?category=job')
    expect(jobs.body.entries).toEqual([])
    const mcp = await call('owner', 'GET', '/api/activity?source=mcp&person=MEMB&target=prod')
    expect(mcp.body.entries).toHaveLength(1)
  })

  it('pages without gaps or repeats while new entries arrive', async () => {
    const db = await getDb()
    await db.insert(organizationActivity).values(
      Array.from({ length: 120 }, (_, i) => ({
        id: uuidv7(),
        organizationId: ORG,
        source: 'app' as const,
        action: 'queue.purged',
        targetId: String(i),
      }))
    )
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page = await call('owner', 'GET', `/api/activity${cursor ? `?cursor=${cursor}` : ''}`)
      seen.push(...page.body.entries.map((e: { targetId: string }) => e.targetId))
      cursor = page.body.nextCursor
      recordActivity(entry({ targetId: 'new' }))
      await drainBackgroundTasks()
    } while (cursor)
    expect(seen).toEqual(Array.from({ length: 120 }, (_, i) => String(119 - i)))
  })

  it('filters by text literally and by moment', async () => {
    recordActivity(entry({ queueName: '100%_done' }))
    recordActivity(entry({ queueName: '100 done', action: 'connection.deleted' }))
    recordActivity(entry({ queueName: 'x', action: 'redis_key.deleted' }))
    await drainBackgroundTasks()
    const get = async (query: string) =>
      (await call('owner', 'GET', `/api/activity?${query}`)).body.entries
    expect(await get('target=%25_')).toHaveLength(1)
    expect(await get('category=connection')).toHaveLength(2)
    const now = Date.now()
    const at = (ms: number) => encodeURIComponent(new Date(ms).toISOString())
    expect(await get(`from=${at(now - 60_000)}&to=${at(now + 60_000)}`)).toHaveLength(3)
    expect(await get(`to=${at(now - 60_000)}`)).toEqual([])
    expect(await get(`from=${encodeURIComponent('2020-01-01T00:00:00+02:00')}`)).toHaveLength(3)
    for (const bad of [
      'cursor=1',
      'from=yesterday',
      'category=nope',
      'source=nope',
      'target=%00',
      'person=a%00b',
    ]) {
      expect((await call('owner', 'GET', `/api/activity?${bad}`)).status).toBe(400)
    }
  })

  it('exports a file that a spreadsheet cannot run, and records the export', async () => {
    recordActivity(entry({ queueName: '=HYPERLINK("http://evil")', targetName: 'a,"b"' }))
    await drainBackgroundTasks()
    const { headers, text } = await call('owner', 'GET', '/api/activity/export')
    expect(headers.get('content-type')).toContain('text/csv')
    expect(headers.get('content-disposition')).toMatch(/durabull-activity-\d{4}-\d\d-\d\d\.csv/)
    expect(text).toContain(`"'=HYPERLINK(""http://evil"")"`)
    expect(text).toContain('"a,""b"""')
    expect(text.split('\r\n')[1]).toMatch(/^"\d{4}-\d\d-\d\dT[\d:.]+Z","owner",/)
    expect((await stored()).at(-1)).toMatchObject({ action: 'activity.exported' })
  })

  it.each([
    '=1+1',
    '+1',
    '-1',
    '@SUM(A1)',
    '\t=1',
    '\r=1',
    '  =1',
    '＝1',
  ])('makes %j plain text', (value) => {
    expect(csvCell(value).replace(/^"/, '').startsWith("'")).toBe(true)
  })

  it('stays plain text for a program that splits at another character', () => {
    expect(csvCell('plain')).toBe('"plain"')
    expect(csvCell('a;=1+1')).toBe(`"a;'=1+1"`)
    expect(csvCell('a\t@x|-2')).toBe(`"a\t'@x|'-2"`)
    expect(csvCell('a;"=1+1')).toBe(`"a;'""=1+1"`)
    expect(csvCell('a-b=c, d')).toBe('"a-b=c, d"')
    expect(csvCell(-1)).toBe('"-1"')
  })

  it('stops an export at its limit and says so', async () => {
    const list = spyOn(activityRepository, 'list').mockImplementation(
      async (_org, _filter, limit) =>
        Array.from({ length: limit }, (_, i) => ({
          id: String(i),
          createdAt: new Date(0),
          source: 'app' as const,
          actorId: null,
          actorName: null,
          clientName: null,
          action: 'queue.purged',
          outcome: 'success' as const,
          connectionId: null,
          connectionName: null,
          queueName: null,
          targetId: null,
          targetName: null,
          count: null,
          detail: null,
        }))
    )
    const { text } = await call('owner', 'GET', '/api/activity/export')
    list.mockRestore()
    const lines = text.trimEnd().split('\r\n')
    expect(lines).toHaveLength(10_002)
    expect(lines.at(-1)).toContain('stops at 10000 entries')
  })

  it('is recorded on every plan, shown on Business, and only hidden by a downgrade', async () => {
    const setPlan = async (planCode: 'free' | 'team' | 'business') => {
      await billingRepository.saveEntitlement({
        organizationId: ORG,
        planCode,
        source: planCode === 'free' ? 'free' : 'subscription',
        catalogVersion: BILLING_CATALOG_VERSION,
        features: [...PLANS[planCode].features],
        limits: {},
        enforced: true,
      } as Parameters<typeof billingRepository.saveEntitlement>[0])
      invalidateEntitlementCache()
    }
    setBillingConfigForTests({ enabled: true })
    try {
      await setPlan('free')
      recordActivity(entry({ queueName: 'recorded-on-free' }))
      await drainBackgroundTasks()
      for (const plan of ['free', 'team'] as const) {
        await setPlan(plan)
        for (const path of ['/api/activity', '/api/activity/export']) {
          const refused = await call('owner', 'GET', path)
          expect([refused.status, refused.body.code]).toEqual([403, 'feature_not_entitled'])
          expect(refused.body.requiredPlan).toBe('business')
        }
      }
      await setPlan('business')
      const shown = await call('owner', 'GET', '/api/activity')
      expect(shown.body.entries[0].queueName).toBe('recorded-on-free')
      expect((await call('member', 'GET', '/api/activity')).status).toBe(403)

      await setPlan('team')
      expect((await call('owner', 'GET', '/api/activity')).status).toBe(403)
      expect(await pruneActivity()).toBe(0)
      expect(await stored()).toHaveLength(1)
    } finally {
      setBillingConfigForTests({ enabled: false })
      invalidateEntitlementCache()
    }
  })

  it('is hidden without accounts', async () => {
    mutableEnv.DURABULL_AUTHLESS = true
    const response = await call('owner', 'GET', '/api/activity')
    mutableEnv.DURABULL_AUTHLESS = false
    expect(response.status).toBe(404)
  })
})

describe('retention', () => {
  const at = (daysAgo: number) => {
    const createdAt = new Date(Date.now() - daysAgo * DAY_MS)
    const hex = createdAt.getTime().toString(16).padStart(12, '0')
    return {
      id: `${hex.slice(0, 8)}-${hex.slice(8)}-7abc-8000-${crypto.randomUUID().slice(-12)}`,
      createdAt,
      organizationId: ORG,
      source: 'app' as const,
      action: 'queue.purged',
      targetId: `${daysAgo}`,
    }
  }

  it('deletes what is older than the setting and keeps the rest', async () => {
    expect(getActivityRetentionDays()).toBe(90)
    await (await getDb()).insert(organizationActivity).values([at(200), at(91), at(89), at(1)])
    // Expired entries are out of the view even before the job runs.
    expect((await call('owner', 'GET', '/api/activity')).body.entries).toHaveLength(2)
    expect(await pruneActivity()).toBe(2)
    expect((await stored()).map((row) => row.targetId)).toEqual(['89', '1'])
  })

  it('stops for a process that is not the owner of the background jobs', async () => {
    await (await getDb()).insert(organizationActivity).values(at(200))
    setBackgroundOwner({
      isCurrent: () => false,
      fence: () => ({ holder: 'x', epoch: 1 }) as never,
    })
    expect(await pruneActivity()).toBe(0)
    setBackgroundOwner(null)
    expect(await pruneActivity()).toBe(1)
  })
})
