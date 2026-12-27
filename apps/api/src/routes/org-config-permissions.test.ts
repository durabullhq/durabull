import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  alertDestinationRepository,
  and,
  authSchema,
  billingRepository,
  closeDb,
  eq,
  getDb,
  linearIntegrationRepository,
  member,
  organization,
  redisConnection,
  redisConnectionRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { createApiApp } from '../app'
import { setBillingConfigForTests } from '../billing/config'
import { invalidateEntitlementCache } from '../billing/entitlements'

const KEY = '0123456789abcdef'.repeat(4)
const ORG = 'org-acme'
const mutableEnv = env as Record<string, unknown>
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR

// Real sign-in and the real app, so nothing between the cookie and the route is assumed.
let dir = ''
let app: Awaited<ReturnType<typeof createApiApp>>['app']
const cookies: Record<string, string> = {}
const userIds: Record<string, string> = {}
let connectionId = ''
let destinationId = ''

// biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted field by field
type Json = any

async function call(as: string, method: string, path: string, body?: unknown) {
  const response = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: cookies[as] },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: Json = null
  try {
    json = JSON.parse(text)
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
  // Without the cached session copy, every request reads the session row.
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

const MEMBERSHIPS: Record<string, string> = {
  owner: 'owner',
  admin: 'admin',
  multi: 'member, admin',
  member: 'member',
}

async function setMemberships() {
  const db = await getDb()
  await db.delete(member).where(eq(member.organizationId, ORG))
  await db.insert(member).values(
    Object.entries(MEMBERSHIPS).map(([name, role]) => ({
      id: `m-${name}`,
      organizationId: ORG,
      userId: userIds[name],
      role,
    }))
  )
}

/** Every request that changes shared configuration, with a body that passes validation. */
function configurationChanges(): Array<[string, string, unknown?]> {
  const connection = { name: 'New', url: 'redis://127.0.0.1:1' }
  const webhook = { name: 'Hook', url: 'https://example.com/hook' }
  return [
    ['POST', '/connections', connection],
    ['PATCH', `/connections/${connectionId}`, { url: 'redis://attacker.example:6379' }],
    ['PATCH', `/connections/${connectionId}`, { enabled: false }],
    ['PATCH', `/connections/${connectionId}`, { isDefault: true }],
    ['DELETE', `/connections/${connectionId}`],
    ['POST', '/connections/test', { url: 'redis://127.0.0.1:1' }],
    ['POST', '/alerts/destinations', { type: 'webhook', ...webhook }],
    ['PATCH', `/alerts/destinations/${destinationId}`, { url: 'https://attacker.example/' }],
    ['PATCH', `/alerts/destinations/${destinationId}`, { signingSecret: 'x'.repeat(16) }],
    ['DELETE', `/alerts/destinations/${destinationId}`],
    ['POST', '/alerts/webhook-destinations', webhook],
    ['PATCH', `/alerts/webhook-destinations/${destinationId}`, { signingSecret: 'x'.repeat(16) }],
    ['DELETE', `/alerts/webhook-destinations/${destinationId}`],
    ['POST', '/alerts/integrations/linear/connect'],
    ['PUT', '/alerts/integrations/linear', { defaultTeamId: 'T' }],
    ['DELETE', '/alerts/integrations/linear'],
    ['POST', '/integrations/slack/connect', { returnTo: 'integrations' }],
    ['PATCH', '/integrations/slack', { actionsEnabled: false }],
    ['DELETE', '/integrations/slack'],
    ['POST', '/service-accounts', { name: 'CI', scopes: ['mcp:discover'] }],
    ['POST', '/service-accounts/00000000-0000-7000-8000-000000000000/rotate', {}],
    ['PATCH', '/service-accounts/00000000-0000-7000-8000-000000000000', { disabled: true }],
    ['DELETE', '/service-accounts/00000000-0000-7000-8000-000000000000'],
  ]
}

async function expectAllRefused(as: string, reason: 'org_admin_required' | 'not_a_member') {
  for (const [method, path, body] of configurationChanges()) {
    const response = await call(as, method, path, body)
    expect([method, path, response.status, response.body?.code]).toEqual([
      method,
      path,
      403,
      reason,
    ])
    expect(response.body.error).toBe('Forbidden')
    if (reason === 'org_admin_required') {
      expect(response.body.message).toContain('Only organization owners and admins can')
    }
  }
}

describe('organization configuration permissions', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'durabull-org-config-'))
    process.env.DURABULL_PGLITE_DIR = dir
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_AUTHLESS = false
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = KEY
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = KEY
    mutableEnv.SLACK_CLIENT_ID = 'slack-client-id'
    mutableEnv.SLACK_CLIENT_SECRET = 'slack-client-secret'
    mutableEnv.SLACK_SIGNING_SECRET = 'slack-signing-secret'
    await closeDb()
    setBillingConfigForTests({ enabled: false })
    app = (await createApiApp({ enableLogging: false })).app
    const db = await getDb()
    await db.insert(organization).values({ id: ORG, name: 'Acme', slug: 'acme' })
    // The outsider's session names the organization without any membership.
    for (const name of [...Object.keys(MEMBERSHIPS), 'outsider']) await signUp(name)
  })

  beforeEach(async () => {
    await setMemberships()
    const db = await getDb()
    await db.delete(redisConnection)
    connectionId = (
      await redisConnectionRepository.create({
        name: 'Production',
        url: 'redis://user:secret@localhost:6379',
        environment: 'production',
        isDefault: false,
        prefix: 'bull',
        allowSelfSignedCerts: false,
        enabled: true,
        organizationId: ORG,
      })
    ).id
    for (const existing of await alertDestinationRepository.listByOrganization(ORG, {})) {
      await alertDestinationRepository.delete(existing.id, ORG)
    }
    destinationId = (
      await alertDestinationRepository.create({
        organizationId: ORG,
        name: 'On-call',
        type: 'webhook',
        url: 'https://example.com/on-call',
        signingSecret: 'original-signing-secret',
        config: {},
      })
    ).id
  })

  afterEach(() => {
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
  })

  afterAll(async () => {
    setBillingConfigForTests(null)
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(dir, { recursive: true, force: true })
  })

  for (const [as, reason] of [
    ['member', 'org_admin_required'],
    ['outsider', 'not_a_member'],
  ] as const) {
    it(`refuses every change by a ${as} and leaves the configuration as it was`, async () => {
      await expectAllRefused(as, reason)
      const connections = await redisConnectionRepository.findAll(ORG)
      expect(connections).toHaveLength(1)
      expect(connections[0]).toMatchObject({
        url: 'redis://user:secret@localhost:6379',
        enabled: true,
        isDefault: false,
      })
      const destinations = await alertDestinationRepository.listByOrganization(ORG, {})
      expect(destinations).toHaveLength(1)
      expect(destinations[0].url).toBe('https://example.com/on-call')
    })
  }

  for (const as of ['owner', 'admin', 'multi']) {
    it(`lets the ${as} account (role "${MEMBERSHIPS[as]}") through`, async () => {
      for (const [method, path, body] of configurationChanges()) {
        const response = await call(as, method, path, body)
        expect([method, path, response.body?.code]).not.toEqual([
          method,
          path,
          'org_admin_required',
        ])
      }
      const created = await call(as, 'POST', '/connections', {
        name: `Made by ${as}`,
        url: 'redis://localhost:6379',
      })
      expect(created.status).toBe(201)
      const id = created.body.connection.id
      expect((await call(as, 'PATCH', `/connections/${id}`, { enabled: false })).status).toBe(200)
      expect((await call(as, 'GET', `/connections/${id}`)).body.connection.url).toBe(
        'redis://localhost:6379'
      )
      expect((await call(as, 'DELETE', `/connections/${id}`)).status).toBe(200)
    })
  }

  it('applies a demotion or removal to the session that is already open', async () => {
    const rename = () => call('admin', 'PATCH', `/connections/${connectionId}`, { name: 'Renamed' })
    expect((await rename()).status).toBe(200)
    expect((await call('admin', 'GET', '/connections')).body.canManage).toBe(true)

    const db = await getDb()
    const isAdmin = and(eq(member.organizationId, ORG), eq(member.userId, userIds.admin))
    await db.update(member).set({ role: 'member' }).where(isAdmin)
    expect((await rename()).status).toBe(403)
    expect((await call('admin', 'GET', '/connections')).body.canManage).toBe(false)
    expect((await call('admin', 'GET', `/connections/${connectionId}`)).body.connection.url).toBe(
      null
    )

    await db.delete(member).where(isAdmin)
    await expectAllRefused('admin', 'not_a_member')
  })

  it('reports a paused seat as paused, for admins too', async () => {
    setBillingConfigForTests({ enabled: true })
    await billingRepository.suspend(ORG, [{ kind: 'member', resourceId: 'm-admin' }], 'test')
    try {
      const response = await call('admin', 'DELETE', `/connections/${connectionId}`)
      expect(response.status).toBe(403)
      expect(response.body.code).toBe('member_suspended')
    } finally {
      await billingRepository.unsuspend(ORG)
    }
  })

  it('tells clients what they may manage, and members keep reading', async () => {
    for (const [as, canManage] of [
      ['owner', true],
      ['multi', true],
      ['member', false],
    ] as const) {
      const connections = await call(as, 'GET', '/connections')
      expect(connections.status).toBe(200)
      expect(connections.body.connections).toHaveLength(1)
      expect(connections.body.canManage).toBe(canManage)
      const destinations = await call(as, 'GET', '/alerts/destinations')
      expect(destinations.body.destinations).toHaveLength(1)
      expect(destinations.body.canManage).toBe(canManage)
      const linear = await call(as, 'GET', '/alerts/integrations/linear')
      expect(linear.body).toEqual({ integration: null, canManage })
    }
    expect((await call('member', 'GET', `/connections/${connectionId}`)).body.connection.url).toBe(
      null
    )
  })

  it('leaves alert rules open to members', async () => {
    const response = await call('member', 'POST', `/c/${connectionId}/alerts/rules`, {
      name: 'Backlog',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      notificationChannels: [{ type: 'destination', destinationId }],
    })
    expect(response.status).toBe(201)
  })

  it('explains environment connections before roles, because no role can edit those', async () => {
    mutableEnv.DURABULL_ENV_CONNECTIONS = true
    for (const as of ['owner', 'member']) {
      const response = await call(as, 'POST', '/connections', {
        name: 'New',
        url: 'redis://localhost:6379',
      })
      expect(response.status).toBe(403)
      expect(response.body.error).toContain('DURABULL_ENV_CONNECTIONS')
    }
  })

  it('looks the role up once per request', async () => {
    const lookup = spyOn(billingRepository, 'findMembership')
    try {
      await call('admin', 'GET', `/connections/${connectionId}`)
      expect(lookup).toHaveBeenCalledTimes(1)
      await call('admin', 'PATCH', `/connections/${connectionId}`, { name: 'Once' })
      expect(lookup).toHaveBeenCalledTimes(2)
    } finally {
      lookup.mockRestore()
    }
  })

  it('has no Linear integration left behind by a refused member', async () => {
    await call('member', 'POST', '/alerts/integrations/linear/connect')
    expect(await linearIntegrationRepository.findByOrganization(ORG)).toBeNull()
  })
})
