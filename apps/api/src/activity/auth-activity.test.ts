import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  authSchema,
  billingResourceSuspension,
  closeDb,
  eq,
  getDb,
  invitation,
  member,
  organization,
  organizationActivity,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { createApiApp } from '../app'
import { setBillingConfigForTests } from '../billing/config'
import { getAuth } from '../lib/auth'
import { drainBackgroundTasks } from '../lib/background-tasks'
import { RECORDED_AUTH_ACTIONS, UNRECORDED_AUTH_ACTIONS } from './catalog'
import { resetActivityRecorderForTests } from './recorder'

const ORG = 'org-acme'
/** Every caller runs this one, so "another active organization" is a real choice for each. */
const OWN = 'org-own'
const PEOPLE = ['owner', 'admin', 'viewer', 'former', 'target', 'invited'] as const
type Person = (typeof PEOPLE)[number]
type Body = Record<string, unknown>

const mutableEnv = env as Record<string, unknown>
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
let dir = ''
let app: Awaited<ReturnType<typeof createApiApp>>['app']
const tokens = {} as Record<Person, string>
const ids = {} as Record<Person, string>

const cookiesOf = (response: Response) =>
  response.headers.getSetCookie().map((value) => value.split(';')[0] ?? '')

async function setActive(person: Person, activeOrganizationId: string | null) {
  await (await getDb())
    .update(authSchema.authSession)
    .set({ activeOrganizationId })
    .where(eq(authSchema.authSession.userId, ids[person]))
}

/** The cookie Better Auth caches a session in for five minutes. Signed, so it is only copied. */
async function cachedSession(person: Person, activeOrganizationId: string | null) {
  await setActive(person, activeOrganizationId)
  const response = await app.request('/api/auth/get-session', {
    headers: { cookie: tokens[person] },
  })
  const cookie = cookiesOf(response).find((value) => value.includes('session_data'))
  if (!cookie) throw new Error('No session cache cookie')
  return cookie
}

const encoders: Record<string, (body: Body) => string> = {
  'application/json': (body) => JSON.stringify(body),
  'application/json; charset=utf-8': (body) => JSON.stringify(body),
  'application/x-www-form-urlencoded+application/json': (body) =>
    new URLSearchParams(flat(body)).toString(),
  'multipart/form-data+application/json; boundary=X': (body) =>
    `${Object.entries(flat(body))
      .map(([key, value]) => `--X\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}`)
      .join('\r\n')}\r\n--X--\r\n`,
}
const flat = (body: Body) =>
  Object.fromEntries(
    Object.entries(body).map(([key, value]) => [
      key,
      typeof value === 'string' ? value : JSON.stringify(value),
    ])
  )

function send(
  action: string,
  body: Body,
  cookie: string,
  { type = 'application/json', query = '' } = {}
) {
  return app.request(`/api/auth/organization/${action}${query}`, {
    method: 'POST',
    headers: { 'content-type': type, origin: String(env.APP_BASE_URL), cookie },
    body: encoders[type]?.(body),
  })
}

async function log() {
  await drainBackgroundTasks()
  const db = await getDb()
  return db.select().from(organizationActivity).orderBy(organizationActivity.id)
}

async function reset() {
  await drainBackgroundTasks()
  resetActivityRecorderForTests()
  const db = await getDb()
  await db.delete(organization)
  await db.insert(organization).values([
    { id: ORG, name: 'Acme', slug: 'acme' },
    { id: OWN, name: 'Own', slug: 'own' },
  ])
  await db.insert(member).values([
    ...(['owner', 'admin', 'viewer'] as const).map((role) => ({
      id: `m-${role}`,
      organizationId: ORG,
      userId: ids[role],
      role,
    })),
    { id: 'm-target', organizationId: ORG, userId: ids.target, role: 'member' },
    ...(['owner', 'admin', 'viewer', 'former', 'invited'] as const).map((person) => ({
      id: `own-${person}`,
      organizationId: OWN,
      userId: ids[person],
      role: 'owner',
    })),
  ])
  await db.insert(invitation).values({
    id: 'inv',
    organizationId: ORG,
    email: 'invited@example.com',
    role: 'viewer',
    status: 'pending',
    expiresAt: new Date(Date.now() + 86_400_000),
    inviterId: ids.owner,
  })
}

async function snapshot() {
  const db = await getDb()
  return {
    organizations: await db.select().from(organization),
    members: await db.select().from(member),
    invitations: await db.select().from(invitation),
  }
}
type Snapshot = Awaited<ReturnType<typeof snapshot>>

/** The success entries that the difference between two states of the database calls for. */
function entriesFor(before: Snapshot, after: Snapshot, caller: string) {
  const entries: string[] = []
  const add = (organizationId: string, action: string, ...about: Array<string | null>) =>
    entries.push([organizationId, action, caller, ...about].join('|'))
  const kept = new Set(after.organizations.map((row) => row.id))
  for (const row of after.organizations) {
    const old = before.organizations.find(({ id }) => id === row.id)
    if (!old) add(row.id, 'team.organization_created', null, null)
    else if (JSON.stringify(old) !== JSON.stringify(row)) {
      add(row.id, 'team.organization_updated', null, null)
    }
  }
  for (const old of before.members) {
    if (!kept.has(old.organizationId)) continue
    const row = after.members.find(({ id }) => id === old.id)
    if (!row && old.userId === caller) add(old.organizationId, 'team.member_left', null, null)
    else if (!row) add(old.organizationId, 'team.member_removed', old.userId, null)
    else if (row.role !== old.role) {
      add(old.organizationId, 'team.role_changed', old.userId, row.role)
    }
  }
  for (const row of after.invitations) {
    const old = before.invitations.find(({ id }) => id === row.id)
    if (!old) add(row.organizationId, 'team.member_invited', row.email, row.role)
    else if (old.status !== row.status) {
      const action = {
        accepted: 'team.invitation_accepted',
        rejected: 'team.invitation_declined',
        canceled: 'team.invitation_cancelled',
      }[row.status as string]
      add(row.organizationId, String(action), row.email, null)
    }
  }
  return entries.sort()
}

const written = (rows: Awaited<ReturnType<typeof log>>) =>
  rows
    .filter((row) => row.outcome === 'success')
    .map((row) => {
      const byName = row.action.startsWith('team.invit') || row.action === 'team.member_invited'
      const to = ['team.role_changed', 'team.member_invited'].includes(row.action)
        ? (row.detail?.to ?? 'NO ROLE')
        : null
      return [
        row.organizationId,
        row.action,
        row.actorId,
        byName ? row.targetName : row.targetId,
        to,
      ].join('|')
    })
    .sort()

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'durabull-auth-activity-'))
  process.env.DURABULL_PGLITE_DIR = dir
  delete process.env.DATABASE_URL
  mutableEnv.DATABASE_URL = undefined
  mutableEnv.DURABULL_AUTHLESS = false
  await closeDb()
  setBillingConfigForTests({ enabled: false })
  app = (await createApiApp({ enableLogging: false })).app
  for (const name of PEOPLE) {
    const response = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: String(env.APP_BASE_URL) },
      body: JSON.stringify({ name, email: `${name}@example.com`, password: 'correct-horse-9' }),
    })
    expect(response.status).toBe(200)
    tokens[name] = cookiesOf(response).find((value) => value.includes('session_token')) ?? ''
    ids[name] = ((await response.json()) as { user: { id: string } }).user.id
  }
  await (await getDb()).update(user).set({ emailVerified: true })
})

beforeEach(reset)

afterAll(async () => {
  setBillingConfigForTests(null)
  await closeDb()
  Object.assign(mutableEnv, original)
  if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
  else delete process.env.DURABULL_PGLITE_DIR
  await rm(dir, { recursive: true, force: true })
})

describe('an organization change that Better Auth answers', () => {
  it.each([
    'viewer',
    'former',
  ] as const)('is not recorded when nothing happened, whatever a %s claims', async (person) => {
    const stale = await cachedSession(person, ORG)
    await setActive(person, null)
    const response = await send(
      'remove-member',
      { memberIdOrEmail: 'm-owner' },
      `${tokens[person]}; ${stale}`,
      { query: '?disableCookieCache=true' }
    )
    // Better Auth answers a change without an organization like this.
    expect([response.status, await response.json()]).toEqual([200, null])
    expect(await log()).toEqual([])
  })

  it.each(Object.keys(encoders))('names who was changed when it is sent as %s', async (type) => {
    await setActive('admin', ORG)
    const role = { memberId: 'm-target', role: 'viewer', organizationId: ORG }
    expect((await send('update-member-role', role, tokens.admin, { type })).status).toBe(200)
    const remove = { memberIdOrEmail: 'm-target', organizationId: ORG }
    expect((await send('remove-member', remove, tokens.admin, { type })).status).toBe(200)
    const about = { targetId: ids.target, targetName: 'target', organizationId: ORG }
    expect(await log()).toMatchObject([
      { ...about, action: 'team.role_changed', detail: { to: 'viewer' } },
      { ...about, action: 'team.member_removed', detail: { from: 'viewer' } },
    ])
  })

  it('names who was removed while the active organization is being switched', async () => {
    const db = await getDb()
    for (let round = 0; round < 20; round++) {
      await setActive('admin', round % 2 ? ORG : OWN)
      const [response] = await Promise.all([
        send('remove-member', { memberIdOrEmail: 'm-target' }, tokens.admin),
        send('set-active', { organizationId: round % 2 ? OWN : ORG }, tokens.admin),
      ])
      if (response.status === 200) {
        await db
          .insert(member)
          .values({ id: 'm-target', organizationId: ORG, userId: ids.target, role: 'member' })
      }
    }
    const rows = (await log()).filter((row) => row.outcome === 'success')
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row).toMatchObject({ organizationId: ORG, targetId: ids.target, targetName: 'target' })
    }
  })

  it('records the role an invitation really has when it is sent again', async () => {
    const response = await send(
      'invite-member',
      { email: 'Invited@example.com', role: 'admin', organizationId: ORG, resend: true },
      tokens.owner
    )
    expect(await response.json()).toMatchObject({ id: 'inv', role: 'viewer' })
    expect(await log()).toMatchObject([
      {
        action: 'team.member_invited',
        targetName: 'invited@example.com',
        detail: { to: 'viewer' },
      },
    ])
  })

  it('keeps an entry small, however much a refused request says', async () => {
    const role = Array.from({ length: 80_000 }, () => 'member')
    const change = { memberId: 'm-owner', role, organizationId: ORG }
    expect((await send('update-member-role', change, tokens.viewer)).status).toBe(403)
    const many = Array.from({ length: 5_000 }, (_, i) => `role-${i}-${'x'.repeat(90)}`)
    const invite = { email: 'x@example.com', role: many, organizationId: ORG }
    expect((await send('invite-member', invite, tokens.viewer)).status).toBeGreaterThanOrEqual(400)
    const rows = await log()
    expect(rows[0]).toMatchObject({ outcome: 'refused', detail: { to: 'member' } })
    for (const row of rows) expect(JSON.stringify(row).length).toBeLessThan(1_500)
  })
})

it('does not let a paused member act with a cached session of another organization', async () => {
  setBillingConfigForTests({ enabled: true })
  const db = await getDb()
  await db.insert(billingResourceSuspension).values({
    organizationId: ORG,
    resourceKind: 'member',
    resourceId: 'm-admin',
    reason: 'plan_limit',
  })
  const stale = await cachedSession('admin', OWN)
  await setActive('admin', ORG)
  for (const query of ['', '?disableCookieCache=true']) {
    const cookie = `${tokens.admin}; ${stale}`
    const response = await send('update', { data: { name: 'Changed' } }, cookie, { query })
    expect(await response.json()).toMatchObject({ code: 'member_suspended' })
  }
  setBillingConfigForTests({ enabled: false })
  expect((await snapshot()).organizations.map((row) => row.name).sort()).toEqual(['Acme', 'Own'])
  // The guard answers inside the recorder, so what it refused is in the log.
  const refused = { action: 'team.organization_updated', outcome: 'refused', actorId: ids.admin }
  expect(await log()).toMatchObject([
    { ...refused, organizationId: ORG },
    { ...refused, organizationId: ORG },
  ])
})

it.each([
  '',
  '?disableCookieCache=true',
])('names the person of the session token when the cached session is somebody else’s (%s)', async (query) => {
  const cookie = `${await cachedSession('owner', ORG)}; ${tokens.admin}`
  await setActive('admin', ORG)
  const response = await send('remove-member', { memberIdOrEmail: 'm-target' }, cookie, { query })
  expect(response.status).toBe(200)
  expect(await log()).toMatchObject([
    { action: 'team.member_removed', actorId: ids.admin, actorName: 'admin' },
  ])
})

it('says that an entry is missing when only its own look at the session failed', async () => {
  await setActive('admin', OWN)
  const { api } = await getAuth()
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  const read = spyOn(api, 'getSession').mockRejectedValue(new Error('connection reset'))
  try {
    const remove = { memberIdOrEmail: 'm-target', organizationId: ORG }
    expect((await send('remove-member', remove, tokens.admin)).status).toBe(200)
    // Refused, and an answer that names no organization: a claim is never enough.
    expect((await send('remove-member', remove, tokens.viewer)).status).toBeGreaterThanOrEqual(400)
    await setActive('viewer', null)
    const nothing = await send('remove-member', { memberIdOrEmail: 'm-owner' }, tokens.viewer)
    expect([nothing.status, await nothing.json()]).toEqual([200, null])
  } finally {
    read.mockRestore()
    errors.mockRestore()
  }
  expect(await log()).toMatchObject([
    { action: 'activity.lost', organizationId: ORG, count: 1, actorId: null },
  ])
})

it('records a change whose raw request has a fragment', async () => {
  const server = Bun.serve({ port: 0, fetch: app.fetch })
  try {
    // A fetch client removes the fragment, so the request is written by hand.
    for (const [path, body] of [
      ['update-member-role#x', { memberId: 'm-target', role: 'viewer', organizationId: ORG }],
      [
        'remove-member#/organization/set-active',
        { memberIdOrEmail: 'm-target', organizationId: ORG },
      ],
    ] as const) {
      const content = JSON.stringify(body)
      const answer = await new Promise<string>((resolve, reject) => {
        let text = ''
        const socket = connect(Number(server.port), '127.0.0.1', () =>
          socket.write(
            [
              `POST /api/auth/organization/${path} HTTP/1.1`,
              'Host: localhost',
              'Connection: close',
              'Content-Type: application/json',
              `Content-Length: ${content.length}`,
              `Origin: ${env.APP_BASE_URL}`,
              `Cookie: ${tokens.admin}`,
              '',
              content,
            ].join('\r\n')
          )
        )
        socket.on('data', (chunk) => {
          text += chunk
        })
        socket.on('close', () => resolve(text))
        socket.on('error', reject)
      })
      expect(answer).toStartWith('HTTP/1.1 200')
    }
  } finally {
    await server.stop(true)
  }
  expect(await log()).toMatchObject([
    { action: 'team.role_changed', targetId: ids.target, detail: { from: 'member', to: 'viewer' } },
    { action: 'team.member_removed', targetId: ids.target },
  ])
})

describe('every state-changing organization endpoint of Better Auth', () => {
  /** What each is sent. A new endpoint fails the first test until it is added here. */
  const requests: Record<string, Body[]> = {
    create: [{ name: 'New', slug: 'new' }],
    update: [{ data: { name: 'Renamed' } }],
    delete: [{}],
    'invite-member': [
      { email: 'new@example.com', role: 'member' },
      { email: 'invited@example.com', role: 'admin', resend: true },
    ],
    'cancel-invitation': [{ invitationId: 'inv' }],
    'accept-invitation': [{ invitationId: 'inv' }],
    'reject-invitation': [{ invitationId: 'inv' }],
    'update-member-role': [
      { memberId: 'm-target', role: 'viewer' },
      { memberId: 'm-owner', role: ['viewer', 'viewer'] },
    ],
    'remove-member': [
      { memberIdOrEmail: 'm-target' },
      { memberIdOrEmail: 'target@example.com' },
      { memberIdOrEmail: 'm-owner' },
    ],
    leave: [{}],
    'set-active': [{}],
    'check-slug': [{ slug: 'acme' }],
    'has-permission': [{ permissions: { member: ['delete'] } }],
  }
  const queries = ['', '?disableCookieCache=true', `?organizationId=${OWN}`]
  const callers = ['owner', 'admin', 'viewer', 'former', 'invited'] as const
  /** What the session really holds, and what the cached cookie says. */
  const sessions: Array<[string, string | null, string | null | undefined, Person?]> = [
    ['no cache', ORG, undefined],
    ['no cache, nothing active', null, undefined],
    ['stale cache, nothing active', null, ORG],
    ['stale cache, another active', OWN, ORG],
    ['cache of somebody else', ORG, ORG, 'owner'],
  ]

  it('is in the table below', async () => {
    const live = Object.values((await getAuth()).api)
      .map((endpoint) => endpoint as unknown as { path?: string; options?: { method?: unknown } })
      .filter(({ options }) => [options?.method].flat().some((method) => method !== 'GET'))
      .flatMap(({ path }) => path?.match(/^\/organization\/(.+)/)?.[1] ?? [])
    expect(Object.keys(requests).sort()).toEqual([...new Set(live)].sort())
    expect(Object.keys(requests).sort()).toEqual(
      [...Object.keys(RECORDED_AUTH_ACTIONS), ...UNRECORDED_AUTH_ACTIONS].sort()
    )
  })

  it.each(
    Object.keys(requests)
  )('%s: the log holds exactly what changed, for every caller, cookie and content type', async (action) => {
    const wrong: string[] = []
    let changes = 0
    for (const person of callers) {
      await reset()
      const cached = new Map<string, string>()
      for (const [name, , cachedActive, cachedPerson = person] of sessions) {
        if (cachedActive !== undefined) {
          cached.set(name, await cachedSession(cachedPerson, cachedActive))
        }
      }
      const variants = (requests[action] ?? []).flatMap((body) => [
        body,
        { ...body, organizationId: ORG },
      ])
      const types = Object.keys(encoders)
      // Every session with every body, and each content type and query in turn, so that all
      // pairs occur without multiplying everything with everything.
      let turn = 0
      for (const [name, active] of sessions) {
        for (const body of variants) {
          for (const type of types) {
            const query = queries[turn++ % queries.length] ?? ''
            await reset()
            await setActive(person, active)
            const before = await snapshot()
            const cookie = [cached.get(name), tokens[person]].filter(Boolean).join('; ')
            const response = await send(action, body, cookie, { type, query })
            const rows = await log()
            const after = await snapshot()
            const expected = entriesFor(before, after, ids[person])
            changes += expected.length
            const actual = written(rows)
            const isMember = (organizationId: string) =>
              before.members.some(
                (row) => row.organizationId === organizationId && row.userId === ids[person]
              )
            const foreign = rows.filter(
              (row) => row.outcome !== 'success' && !isMember(row.organizationId)
            )
            const isResend = body.resend && response.status === 200
            // Sending an invitation again changes only its expiry, and is recorded on purpose.
            const same = isResend
              ? actual.length === 1 &&
                actual[0]?.endsWith('|invited@example.com|viewer') &&
                actual[0].startsWith(`${ORG}|team.member_invited|${ids[person]}|`)
              : JSON.stringify(actual) === JSON.stringify(expected)
            if (!same || foreign.length > 0) {
              wrong.push(
                `${person}, ${name}, ${type}, ${query}, ${JSON.stringify(body)} → ${response.status}: ` +
                  `expected ${JSON.stringify(expected)}, got ${JSON.stringify(rows.map((row) => [row.organizationId, row.action, row.outcome, row.targetId, row.detail]))}`
              )
            }
          }
        }
      }
    }
    expect(wrong).toEqual([])
    // Otherwise the table would prove nothing about this endpoint.
    const recorded = Object.hasOwn(RECORDED_AUTH_ACTIONS, action) && action !== 'delete'
    if (recorded) expect(changes).toBeGreaterThan(0)
  }, 120_000)

  it.each([
    'remove-member/',
    '/remove-member',
    'remove%2Dmember',
    'remove-member%2F',
    'Remove-Member',
  ])('is recorded or refused when its path is written as %s', async (path) => {
    const before = await snapshot()
    await send(path, { memberIdOrEmail: 'm-target', organizationId: ORG }, tokens.admin)
    const rows = await log()
    expect(written(rows)).toEqual(entriesFor(before, await snapshot(), ids.admin))
  })
})
