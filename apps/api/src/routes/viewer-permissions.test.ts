import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  and,
  authSchema,
  billingRepository,
  closeDb,
  eq,
  getDb,
  member,
  organization,
  redisConnectionRepository,
  redisConnectorRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { createApiApp } from '../app'
import { setBillingConfigForTests } from '../billing/config'
import { type FakeRedis, fakeRedis } from '../connector/testing'

const KEY = '0123456789abcdef'.repeat(4)
const ORG = 'org-acme'
const mutableEnv = env as Record<string, unknown>
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR

/**
 * Every route that is not a plain read. A new one fails the first test below
 * until it is added here, which is the moment to decide who may call it.
 * Almost always that is `refused`: the guard already refuses viewers.
 */
const REFUSED_TO_VIEWERS = [
  'POST /api/connections',
  'PATCH /api/connections/:id',
  'DELETE /api/connections/:id',
  'POST /api/connections/test',
  'POST /api/connections/:id/reconnect',
  'POST /api/connectors',
  'POST /api/connectors/:id/rotate',
  'POST /api/connectors/:id/revoke',
  'POST /api/billing/checkout',
  'POST /api/billing/checkout/confirm',
  'POST /api/billing/checkout/cancel',
  'POST /api/billing/portal',
  'POST /api/billing/refresh',
  'PUT /api/billing/allocation',
  'POST /api/service-accounts',
  'POST /api/service-accounts/:id/rotate',
  'PATCH /api/service-accounts/:id',
  'DELETE /api/service-accounts/:id',
  'POST /api/alerts/destinations',
  'PATCH /api/alerts/destinations/:destinationId',
  'DELETE /api/alerts/destinations/:destinationId',
  'POST /api/alerts/destinations/:destinationId/test',
  'POST /api/alerts/webhook-destinations',
  'PATCH /api/alerts/webhook-destinations/:destinationId',
  'DELETE /api/alerts/webhook-destinations/:destinationId',
  'POST /api/alerts/webhook-destinations/:destinationId/test',
  'POST /api/alerts/events/:eventId/resolve',
  'POST /api/alerts/events/:eventId/acknowledge',
  'DELETE /api/alerts/events/:eventId/acknowledge',
  'POST /api/alerts/integrations/linear/connect',
  'PUT /api/alerts/integrations/linear',
  'DELETE /api/alerts/integrations/linear',
  'POST /api/alerts/integrations/linear/test',
  'POST /api/integrations/slack/connect',
  'PATCH /api/integrations/slack',
  'DELETE /api/integrations/slack',
  'POST /api/integrations/slack/test',
  'POST /api/c/:connectionId/alerts/rules',
  'PATCH /api/c/:connectionId/alerts/rules/:ruleId',
  'DELETE /api/c/:connectionId/alerts/rules/:ruleId',
  'POST /api/c/:connectionId/alerts/rules/:ruleId/snooze',
  'DELETE /api/c/:connectionId/alerts/rules/:ruleId/snooze',
  'POST /api/c/:connectionId/alerts/rules/:ruleId/test',
  'POST /api/c/:connectionId/alerts/webhooks/test',
  'POST /api/c/:connectionId/alerts/events/resolve-bulk',
  'POST /api/c/:connectionId/alerts/events/:eventId/resolve',
  'POST /api/c/:connectionId/alerts/events/:eventId/acknowledge',
  'DELETE /api/c/:connectionId/alerts/events/:eventId/acknowledge',
  'POST /api/c/:connectionId/alerts/events/:eventId/deliveries/:deliveryId/retry',
  'POST /api/c/:connectionId/queues/:queueName/pause',
  'POST /api/c/:connectionId/queues/:queueName/resume',
  'PUT /api/c/:connectionId/queues/:queueName/flow-controls',
  'POST /api/c/:connectionId/queues/:queueName/flow-controls/clear-rate-limit',
  'POST /api/c/:connectionId/queues/:queueName/clean',
  'POST /api/c/:connectionId/queues/:queueName/purge',
  'POST /api/c/:connectionId/queues/:queueName/obliterate',
  'DELETE /api/c/:connectionId/queues/:queueName',
  'DELETE /api/c/:connectionId/queues/:queueName/jobs/:jobId/logs',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/logs/clear',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/stacktraces/clear',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/data',
  'POST /api/c/:connectionId/queues/:queueName/jobs/:jobId/retry',
  'POST /api/c/:connectionId/queues/:queueName/jobs/retry',
  'POST /api/c/:connectionId/queues/:queueName/failed-groups/retry',
  'POST /api/c/:connectionId/queues/:queueName/jobs/remove',
  'POST /api/c/:connectionId/queues/:queueName/jobs/invoke',
  'POST /api/c/:connectionId/queues/:queueName/jobs',
  'POST /api/c/:connectionId/scheduled-jobs/queue/:queueName',
  'PUT /api/c/:connectionId/scheduled-jobs/queue/:queueName/:schedulerId',
  'DELETE /api/c/:connectionId/scheduled-jobs/queue/:queueName/:schedulerId',
  'DELETE /api/c/:connectionId/redis-keys/:key',
]

/** Open to viewers, see `OPEN_TO_VIEWERS` for why. */
const OPEN = [
  'PUT /api/user-settings',
  'PUT /api/user-settings/weekly-email',
  'POST /api/connectors/:id/check',
  'POST /api/c/:connectionId/queues/discovery',
  'POST /api/billing/events/upgrade-prompt',
]

/** Not part of the signed-in API: no member session decides these. */
const OTHER_AUTHENTICATION = [
  // Anonymous product analytics.
  'POST /api/telemetry/collect',
  'POST /api/telemetry/events',
  'ALL /ingest/*',
  // Signed by Durabull: the link in a weekly summary email.
  'POST /api/email/unsubscribe',
  // Signed by Stripe and Slack. Slack actions check the member's role themselves.
  'POST /api/billing/webhook',
  'POST /api/slack/events',
  'POST /api/slack/commands',
  'POST /api/slack/interactions',
  // Better Auth, with its own roles (see packages/auth organization-roles.test.ts).
  'ALL /api/auth/*',
  // The MCP policy engine checks the role per tool call (see mcp/mount.test.ts).
  'ALL /mcp',
]

/**
 * Middleware, which Hono registers for every method like an `.all()` endpoint.
 * Listed by path, because the two cannot be told apart by their code.
 */
const MIDDLEWARE = [
  'ALL /*',
  'ALL /.well-known/oauth-authorization-server',
  'ALL /.well-known/oauth-protected-resource',
  'ALL /api/*',
  'ALL /api/activity/*',
  'ALL /api/alerts/*',
  'ALL /api/alerts/destinations/*',
  'ALL /api/alerts/webhook-destinations/*',
  'ALL /api/app/config',
  'ALL /api/auth/organization/*',
  'ALL /api/billing/*',
  'ALL /api/c/:connectionId/*',
  'ALL /api/connections/*',
  'ALL /api/connectors/*',
  'ALL /api/email/unsubscribe',
  'ALL /api/integrations/*',
  'ALL /api/integrations/slack/*',
  'ALL /api/mcp/*',
  'ALL /api/service-accounts/*',
  'ALL /api/session',
  'ALL /api/slack/*',
  'ALL /api/team/*',
  'ALL /api/telemetry/collect',
  'ALL /api/user-settings/*',
  'ALL /mcp/*',
]

let dir = ''
let app: Awaited<ReturnType<typeof createApiApp>>['app']
const cookies: Record<string, string> = {}
const userIds: Record<string, string> = {}
let connectionId = ''

/** Registered endpoints that may change something. */
function changingRoutes(): string[] {
  const middleware = new Set(MIDDLEWARE)
  const routes = app.routes
    .filter((route) => !['GET', 'HEAD', 'OPTIONS'].includes(route.method))
    // A handler that takes no `next` is an endpoint, even on a listed path.
    .map((route) => ({ name: `${route.method} ${route.path}`, ends: route.handler.length < 2 }))
    .filter((route) => route.ends || !middleware.has(route.name))
  return [...new Set(routes.map((route) => route.name))]
}

async function call(as: string, route: string, body?: unknown) {
  const [method, path] = route.split(' ')
  const url = path
    .replace(':connectionId', connectionId)
    .replace(/^\/api\/connections\/:id$/, `/api/connections/${connectionId}`)
    .replace(/:\w+/g, 'x')
  const response = await app.request(url, {
    method,
    headers: { 'content-type': 'application/json', cookie: cookies[as] ?? '' },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
  })
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted field by field
  let json: any = null
  try {
    json = await response.json()
  } catch {}
  return { status: response.status, body: json }
}

async function signUp(name: string) {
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
  const db = await getDb()
  await db
    .update(authSchema.authSession)
    .set({ activeOrganizationId: ORG })
    .where(eq(authSchema.authSession.userId, userIds[name]))
}

async function setRole(name: string, role: string) {
  const db = await getDb()
  await db
    .update(member)
    .set({ role })
    .where(and(eq(member.organizationId, ORG), eq(member.userId, userIds[name])))
}

const RULE = 'POST /api/c/:connectionId/alerts/rules'
const RULE_BODY = {
  name: 'Backlog',
  type: 'failure_threshold',
  config: { count: 5, windowMinutes: 5 },
  notificationChannels: [],
}

let redis: FakeRedis

describe('viewer role', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'durabull-viewer-'))
    process.env.DURABULL_PGLITE_DIR = dir
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_AUTHLESS = false
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    // Off by default, and then its routes are not there to be checked.
    mutableEnv.DURABULL_CONNECTOR_ENABLED = true
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = KEY
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = KEY
    await closeDb()
    setBillingConfigForTests({ enabled: false })
    app = (await createApiApp({ enableLogging: false })).app
    const db = await getDb()
    await db.insert(organization).values({ id: ORG, name: 'Acme', slug: 'acme' })
    for (const name of ['member', 'viewer']) {
      await signUp(name)
      await db
        .insert(member)
        .values({ id: `m-${name}`, organizationId: ORG, userId: userIds[name], role: name })
    }
    await signUp('outsider')
    // One that answers: a discovery that fails before the request waits for it is an unhandled error.
    redis = await fakeRedis(([name]) =>
      name?.toLowerCase() === 'scan' ? '*2\r\n$1\r\n0\r\n*0\r\n' : undefined
    )
    connectionId = (
      await redisConnectionRepository.create({
        name: 'Production',
        url: redis.url.replace('redis://', 'redis://user:secret@'),
        environment: 'production',
        isDefault: true,
        prefix: 'bull',
        allowSelfSignedCerts: false,
        enabled: true,
        organizationId: ORG,
      })
    ).id
  })

  beforeEach(async () => {
    await setRole('viewer', 'viewer')
    await setRole('member', 'member')
  })

  afterAll(async () => {
    setBillingConfigForTests(null)
    redis.close()
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(dir, { recursive: true, force: true })
  })

  it('has a decision for every route that can change something', () => {
    expect(changingRoutes().sort()).toEqual(
      [...REFUSED_TO_VIEWERS, ...OPEN, ...OTHER_AUTHENTICATION].sort()
    )
  })

  it('refuses a viewer on every changing route of the signed-in API', async () => {
    // From the live route table, not the list above, so neither can hide a gap.
    const skipped = new Set([...OPEN, ...OTHER_AUTHENTICATION])
    const routes = changingRoutes().filter((route) => !skipped.has(route))
    expect(routes.length).toBeGreaterThan(50)
    for (const route of routes) {
      const response = await call('viewer', route)
      expect([route, response.status, response.body?.code]).toEqual([route, 403, 'read_only_role'])
      expect(response.body.message).toContain('look at this organization but not change it')
    }
  })

  it('does not refuse a viewer their own settings and the bookkeeping requests', async () => {
    // Only that the role is no obstacle. Saving a theme fails for every role here,
    // because user_settings.id is a uuid column and these user ids are not uuids.
    for (const route of OPEN) {
      // Waited for, so that the scan does not outlive this test.
      const url = route.replace(/discovery$/, 'discovery?wait=1')
      expect([route, (await call('viewer', url)).body?.code]).not.toEqual([route, 'read_only_role'])
    }
  })

  it('shows a viewer what a member sees, without secrets', async () => {
    for (const route of [
      'GET /api/session',
      'GET /api/team/members',
      'GET /api/service-accounts',
      'GET /api/alerts/destinations',
      'GET /api/alerts/events',
      'GET /api/alerts/summary',
      'GET /api/c/:connectionId/alerts/rules',
      'GET /api/c/:connectionId/alerts/suggestions',
      'GET /api/connections/:id',
    ]) {
      const asMember = await call('member', route)
      const asViewer = await call('viewer', route)
      expect([route, asViewer.status]).toEqual([route, 200])
      expect(asMember.status).toBe(200)
      expect(JSON.stringify(asViewer.body)).not.toContain('user:secret')
    }
    const connections = await call('viewer', 'GET /api/connections')
    expect(connections.body).toMatchObject({ canManage: false, canOperate: false })
    expect(connections.body.connections).toHaveLength(1)
    expect((await call('member', 'GET /api/connections')).body).toMatchObject({
      canManage: false,
      canOperate: true,
    })
  })

  it('keeps what a member may do, and applies a role change to the open session', async () => {
    expect((await call('member', RULE, RULE_BODY)).status).toBe(201)
    await setRole('member', 'viewer')
    expect((await call('member', RULE, RULE_BODY)).body.code).toBe('read_only_role')
    await setRole('viewer', 'member')
    expect((await call('viewer', RULE, RULE_BODY)).status).toBe(201)
  })

  it('shows a private connection to everybody, and its token to owners and admins only', async () => {
    const { id } = await redisConnectorRepository.create(
      {
        name: 'Private',
        environment: 'staging',
        prefix: 'bull',
        isDefault: false,
        organizationId: ORG,
      },
      () => 'h'.repeat(43)
    )
    for (const name of ['member', 'viewer']) {
      expect((await call(name, `GET /api/connectors/${id}`)).status).toBe(200)
      // The page asks for this by itself.
      expect((await call(name, `POST /api/connectors/${id}/check`)).status).toBe(200)
    }
    const changes = ['', `/${id}/rotate`, `/${id}/revoke`]
    for (const path of changes) {
      const refused = await call('member', `POST /api/connectors${path}`, { name: 'Mine' })
      expect([path, refused.status, refused.body.code]).toEqual([path, 403, 'org_admin_required'])
    }
    await setRole('member', 'admin')
    expect((await call('member', `POST /api/connectors/${id}/rotate`)).status).toBe(200)
    await redisConnectionRepository.deleteIfNoAlertRules(id, ORG)
  })

  it('never reads a role wider than it is written', async () => {
    for (const role of ['viewer,member', 'member, viewer', 'support', 'Member', '']) {
      await setRole('viewer', role)
      expect([role, (await call('viewer', RULE, RULE_BODY)).body.code]).toEqual([
        role,
        'read_only_role',
      ])
    }
  })

  it('refuses someone who is not a member, with a reason of its own', async () => {
    const response = await call('outsider', RULE, RULE_BODY)
    expect(response.status).toBe(403)
    expect(response.body.code).toBe('not_a_member')
  })

  it('is not avoided by the shape of the request', async () => {
    const rule = `/api/c/${connectionId}/alerts/rules`
    const discovery = `/api/c/${connectionId}/queues/discovery`
    const headers = { 'content-type': 'application/json', cookie: cookies.viewer }
    for (const [url, extra] of [
      [`${rule}?x=/api/user-settings`, {}],
      [rule, { 'x-http-method-override': 'GET' }],
      [`${discovery}/../../alerts/rules`, {}],
      // A queue named like an open route.
      [`/api/c/${connectionId}/queues/discovery/pause`, {}],
    ] as const) {
      const response = await app.request(url, {
        method: 'POST',
        headers: { ...headers, ...extra },
        body: JSON.stringify(RULE_BODY),
      })
      expect([url, response.status]).toEqual([url, 403])
    }
  })

  it('leaves the single local user unrestricted', async () => {
    mutableEnv.DURABULL_AUTHLESS = true
    try {
      // No local organization exists here, so it is enough that no role refused it.
      const response = await call('viewer', 'POST /api/connections/test', {})
      expect(response.body?.code).not.toBe('read_only_role')
      expect(response.body?.code).not.toBe('not_a_member')
    } finally {
      mutableEnv.DURABULL_AUTHLESS = false
    }
  })

  it('adds no role lookup to the one the session check makes', async () => {
    const lookup = spyOn(billingRepository, 'findMembership')
    try {
      await call('viewer', RULE, RULE_BODY)
      expect(lookup).toHaveBeenCalledTimes(1)
      await call('viewer', 'GET /api/c/:connectionId/alerts/rules')
      expect(lookup).toHaveBeenCalledTimes(2)
      await call('member', RULE, RULE_BODY)
      expect(lookup).toHaveBeenCalledTimes(3)
      await call('viewer', 'POST /api/service-accounts')
      expect(lookup).toHaveBeenCalledTimes(4)
    } finally {
      lookup.mockRestore()
    }
  })
})
