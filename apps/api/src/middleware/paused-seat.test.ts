import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  billingResourceSuspension,
  closeDb,
  eq,
  getDb,
  invitation,
  member,
  organization,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { Hono } from 'hono'
import { setBillingConfigForTests } from '../billing/config'
import { getAuth } from '../lib/auth'
import { suspendedMemberAuthGuard } from './billing-auth-guard'

const mutableEnv = env as { DATABASE_URL?: string; BETTER_AUTH_SECRET?: string }
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
let tempDir = ''
const cookies = new Map<string, string>()
let userId = ''

const app = new Hono()
  .use('/api/auth/organization/*', suspendedMemberAuthGuard)
  .all('/api/auth/*', async (c) => (await getAuth()).handler(c.req.raw))

/** Send a request as the paused admin of org-a, through the guard to the real Better Auth. */
async function post(action: string, body: unknown, contentType = 'application/json') {
  const response = await app.request(`http://localhost:3000/api/auth/${action}`, {
    method: 'POST',
    headers: {
      'content-type': contentType,
      origin: 'http://localhost:3000',
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  // Keep cookies like a browser: one of them carries the active organization.
  for (const header of response.headers.getSetCookie()) {
    const [pair = ''] = header.split(';')
    const separator = pair.indexOf('=')
    cookies.set(pair.slice(0, separator), pair.slice(separator + 1))
  }
  return response
}

async function invitationStatus() {
  const db = await getDb()
  const [row] = await db.select().from(invitation).where(eq(invitation.id, 'invite-a'))
  return row?.status
}

async function organizationName(id: string) {
  const db = await getDb()
  const [row] = await db.select().from(organization).where(eq(organization.id, id))
  return row?.name
}

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'durabull-paused-seat-'))
  process.env.DURABULL_PGLITE_DIR = tempDir
  mutableEnv.DATABASE_URL = ''
  mutableEnv.BETTER_AUTH_SECRET ??= 'test-secret-with-more-than-32-characters'
  setBillingConfigForTests({ enabled: true })
  const response = await post('sign-up/email', {
    name: 'Ada',
    email: 'ada@example.test',
    password: 'correct-horse-battery',
  })
  expect(response.status).toBe(200)
  userId = ((await response.json()) as { user: { id: string } }).user.id
})

beforeEach(async () => {
  const db = await getDb()
  await db.delete(organization)
  await db.insert(organization).values([
    { id: 'org-a', name: 'A', slug: 'a', createdAt: new Date() },
    { id: 'org-b', name: 'B', slug: 'b', createdAt: new Date() },
  ])
  await db.insert(member).values([
    { id: 'm-a', organizationId: 'org-a', userId, role: 'admin', createdAt: new Date() },
    { id: 'm-b', organizationId: 'org-b', userId, role: 'owner', createdAt: new Date() },
  ])
  await db.insert(invitation).values({
    id: 'invite-a',
    organizationId: 'org-a',
    email: 'new@example.test',
    role: 'member',
    status: 'pending',
    expiresAt: new Date(Date.now() + 86_400_000),
    inviterId: userId,
  })
  await db.insert(billingResourceSuspension).values({
    organizationId: 'org-a',
    resourceKind: 'member',
    resourceId: 'm-a',
    reason: 'plan_limit',
  })
})

afterAll(async () => {
  const db = await getDb()
  await db.delete(user)
  await closeDb()
  setBillingConfigForTests(null)
  Object.assign(mutableEnv, original)
  if (originalPgliteDir === undefined) delete process.env.DURABULL_PGLITE_DIR
  else process.env.DURABULL_PGLITE_DIR = originalPgliteDir
  await rm(tempDir, { recursive: true, force: true })
})

describe('a member whose seat is paused', () => {
  it.each([
    ['names the organization', { organizationId: 'org-a' }],
    ['leaves the organization out', {}],
    ['sends an empty organization', { organizationId: '' }],
  ])('cannot change the organization when the request %s', async (_name, target) => {
    await post('organization/set-active', { organizationId: 'org-a' })

    const response = await post('organization/update', { ...target, data: { name: 'Changed' } })

    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'member_suspended' })
    expect(await organizationName('org-a')).toBe('A')
  })

  it('cannot use a stale cookie to hide which organization is active', async () => {
    await post('organization/set-active', { organizationId: 'org-b' })
    const stale = new Map(cookies)
    await post('organization/set-active', { organizationId: 'org-a' })
    for (const [name, value] of stale) cookies.set(name, value)

    const response = await post('organization/update?disableCookieCache=true', {
      data: { name: 'Changed' },
    })

    expect(response.status).toBe(403)
    expect(await organizationName('org-a')).toBe('A')
  })

  it('cannot borrow the cached session of a second account', async () => {
    const paused = new Map(cookies)
    cookies.clear()
    await post('sign-up/email', {
      name: 'Second',
      email: 'second@example.test',
      password: 'correct-horse-battery',
    })
    for (const [name, value] of paused) {
      if (name.includes('session_token')) cookies.set(name, value)
    }
    const mixed = new Map(cookies)
    const answers: number[] = []
    for (const query of ['', '?disableCookieCache=true', '?disableCookieCache=false']) {
      cookies.clear()
      for (const [name, value] of mixed) cookies.set(name, value)
      const response = await post(`organization/update${query}`, {
        organizationId: 'org-a',
        data: { name: 'Changed' },
      })
      answers.push(response.status)
    }
    cookies.clear()
    for (const [name, value] of paused) cookies.set(name, value)

    expect(await organizationName('org-a')).toBe('A')
    expect(answers).toEqual([401, 401, 401])
  })

  it('cannot hide the action behind a fragment, which a browser never sends', async () => {
    const response = await post('organization/cancel-invitation#x', {
      invitationId: 'invite-a',
      organizationId: 'org-b',
    })

    expect(await invitationStatus()).toBe('pending')
    expect(response.status).toBe(403)
  })

  it.each([
    [
      'application/x-www-form-urlencoded+application/json',
      'organizationId=org-a&memberIdOrEmail=m-other',
    ],
    [
      'multipart/form-data+application/json; boundary=X',
      '--X\r\nContent-Disposition: form-data; name="organizationId"\r\n\r\norg-a\r\n--X\r\nContent-Disposition: form-data; name="memberIdOrEmail"\r\n\r\nm-other\r\n--X--\r\n',
    ],
  ])('cannot remove a member with a form sent as %s', async (contentType, body) => {
    const db = await getDb()
    await db.delete(user).where(eq(user.id, 'user-other'))
    await db.insert(user).values({ id: 'user-other', name: 'Bo', email: 'bo@example.test' })
    await db.insert(member).values({
      id: 'm-other',
      organizationId: 'org-a',
      userId: 'user-other',
      role: 'member',
      createdAt: new Date(),
    })
    await post('organization/set-active', { organizationId: 'org-b' })

    const response = await post('organization/remove-member', body, contentType)

    expect(await db.select().from(member).where(eq(member.id, 'm-other'))).toHaveLength(1)
    expect(response.status).toBe(415)
  })

  it('cannot cancel an invitation while another organization is active or named', async () => {
    await post('organization/set-active', { organizationId: 'org-b' })

    for (const decoy of [{}, { organizationId: 'org-b' }]) {
      const response = await post('organization/cancel-invitation', {
        invitationId: 'invite-a',
        ...decoy,
      })
      expect(response.status).toBe(403)
      expect(await invitationStatus()).toBe('pending')
    }
  })

  it.each([
    'cancel-invitation/',
    'cancel-invitation//',
    '/cancel-invitation',
    'cancel%2Dinvitation',
  ])('cannot cancel an invitation by spelling the path as %s', async (action) => {
    await post('organization/set-active', { organizationId: 'org-b' })

    await post(`organization/${action}`, { invitationId: 'invite-a' })

    expect(await invitationStatus()).toBe('pending')
  })

  it('can still work in an organization where the seat is not paused', async () => {
    await post('organization/set-active', { organizationId: 'org-a' })

    const response = await post('organization/update', {
      organizationId: 'org-b',
      data: { name: 'Changed' },
    })

    expect(response.status).toBe(200)
    expect(await organizationName('org-b')).toBe('Changed')
  })

  it('can cancel an invitation again once the seat is back', async () => {
    const db = await getDb()
    await db.delete(billingResourceSuspension)

    const response = await post('organization/cancel-invitation', { invitationId: 'invite-a' })

    expect(response.status).toBe(200)
    expect(await invitationStatus()).toBe('canceled')
  })
})
