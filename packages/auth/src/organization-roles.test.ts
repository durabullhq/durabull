import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, eq, getDb, invitation, member, user } from '@durabull/dal'
import { env } from '@durabull/env'
import { type Auth, createAuth } from './index'

const baseURL = 'http://localhost:5173'
const originalDatabaseUrl = env.DATABASE_URL
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
let dataDir: string
let auth: Auth
let organizationId: string
const cookies: Record<string, string> = {}
const memberIds: Record<string, string> = {}

async function request(path: string, body: Record<string, unknown>, as?: string) {
  return auth.handler(
    new Request(`${baseURL}/api/auth${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseURL,
        ...(as ? { cookie: cookies[as] } : {}),
      },
      body: JSON.stringify(body),
    })
  )
}

async function signUp(name: string) {
  const response = await request('/sign-up/email', {
    name,
    email: `${name}@example.com`,
    password: 'correct-horse-battery-staple',
  })
  expect(response.status).toBe(200)
  cookies[name] = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  return ((await response.json()) as { user: { id: string } }).user.id
}

async function storedRole(name: string) {
  const db = await getDb()
  const [row] = await db.select().from(member).where(eq(member.id, memberIds[name]))
  return row.role
}

/** Better Auth's own organization endpoints: who may change people and roles. */
describe('organization role changes through Better Auth', () => {
  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'durabull-organization-roles-'))
    env.DATABASE_URL = undefined
    process.env.DURABULL_PGLITE_DIR = dataDir
    await closeDb()
    auth = await createAuth({ baseURL, trustedOrigins: [baseURL] })

    await signUp('owner')
    const created = await request('/organization/create', { name: 'Acme', slug: 'acme' }, 'owner')
    expect(created.status).toBe(200)
    organizationId = ((await created.json()) as { id: string }).id
    const db = await getDb()
    for (const role of ['admin', 'member', 'viewer']) {
      const userId = await signUp(role)
      memberIds[role] = `member-${role}`
      await db.insert(member).values({ id: memberIds[role], organizationId, userId, role })
    }
    await signUp('outsider')
  })

  afterAll(async () => {
    await closeDb()
    env.DATABASE_URL = originalDatabaseUrl
    if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(dataDir, { recursive: true, force: true })
  })

  for (const caller of ['member', 'viewer', 'outsider']) {
    it(`refuses every membership and organization change by a ${caller}`, async () => {
      const calls: Array<[string, Record<string, unknown>]> = [
        ['/organization/invite-member', { email: 'new@example.com', role: 'member' }],
        ['/organization/update-member-role', { memberId: memberIds.member, role: 'admin' }],
        ['/organization/remove-member', { memberIdOrEmail: memberIds.admin }],
        ['/organization/update', { data: { name: 'Taken over' } }],
        ['/organization/delete', {}],
      ]
      for (const [path, body] of calls) {
        const response = await request(path, { ...body, organizationId }, caller)
        expect([path, response.ok]).toEqual([path, false])
      }
      expect(await storedRole('member')).toBe('member')
      expect(await storedRole('admin')).toBe('admin')
      expect(await storedRole('viewer')).toBe('viewer')
    })
  }

  it('does not let a viewer give themselves another role', async () => {
    for (const role of ['member', 'admin', 'owner', ['member']]) {
      const response = await request(
        '/organization/update-member-role',
        { memberId: memberIds.viewer, role, organizationId },
        'viewer'
      )
      expect(response.ok).toBe(false)
    }
    expect(await storedRole('viewer')).toBe('viewer')
  })

  // Better Auth 1.4 compares the submitted string with "owner" as a whole, but
  // stores and later splits it, so these used to make an admin an owner.
  for (const role of [
    'admin,owner',
    'owner ',
    ' owner',
    'admin, owner',
    ['admin', 'member,owner'],
    // Two opposite rights in one role, and names nobody defined.
    'viewer,admin',
    ['viewer', 'admin'],
    ['member', 'viewer'],
    'support',
    'Viewer',
    [],
    '',
  ]) {
    it(`refuses an admin the unclear role ${JSON.stringify(role)}`, async () => {
      const update = await request(
        '/organization/update-member-role',
        { memberId: memberIds.admin, role, organizationId },
        'admin'
      )
      expect(update.ok).toBe(false)
      expect(await storedRole('admin')).toBe('admin')

      const invite = await request(
        '/organization/invite-member',
        { email: 'accomplice@example.com', role, organizationId },
        'admin'
      )
      expect(invite.ok).toBe(false)
      const db = await getDb()
      expect(await db.select().from(invitation)).toHaveLength(0)
    })
  }

  it('does not honour a multi-role invitation stored before the check existed', async () => {
    const db = await getDb()
    const pendingInvite = async (email: string, role: string) => {
      const id = `invite-${role}`
      const [owner] = await db.select().from(user).where(eq(user.email, 'owner@example.com'))
      await db.insert(invitation).values({
        id,
        organizationId,
        email,
        role,
        status: 'pending',
        expiresAt: new Date(Date.now() + 60_000),
        inviterId: owner.id,
      })
      return id
    }
    const row = async (id: string) =>
      (await db.select().from(invitation).where(eq(invitation.id, id)))[0]

    for (const role of ['admin,owner', 'owner ']) {
      const id = await pendingInvite('outsider@example.com', role)
      const before = await row(id)

      // Resending keeps the stored role even though the request names a harmless one.
      const resend = await request(
        '/organization/invite-member',
        { email: 'Outsider@example.com', role: 'member', organizationId, resend: true },
        'admin'
      )
      expect(resend.status).toBe(400)
      expect(((await resend.json()) as { code: string }).code).toBe('invalid_invitation_role')
      expect((await row(id)).expiresAt).toEqual(before.expiresAt)

      const accept = await request(
        '/organization/accept-invitation',
        { invitationId: id },
        'outsider'
      )
      expect(accept.status).toBe(400)
      expect(((await accept.json()) as { code: string }).code).toBe('invalid_invitation_role')
      expect((await row(id)).status).toBe('pending')
      expect(await db.select().from(member)).toHaveLength(4)

      // The way out that the message names.
      const cancel = await request('/organization/cancel-invitation', { invitationId: id }, 'admin')
      expect(cancel.status).toBe(200)
    }
  })

  it('refuses new invitations with several roles, which nobody could accept', async () => {
    const invite = await request(
      '/organization/invite-member',
      { email: 'new@example.com', role: ['admin', 'member'], organizationId },
      'owner'
    )
    expect(invite.status).toBe(400)
  })

  it('still sends, resends and accepts an invitation with one role', async () => {
    const invite = (resend?: boolean) =>
      request(
        '/organization/invite-member',
        { email: 'outsider@example.com', role: 'member', organizationId, resend },
        'admin'
      )
    const sent = await invite()
    expect(sent.status).toBe(200)
    expect((await invite(true)).status).toBe(200)
    const { id } = (await sent.json()) as { id: string }
    const accept = await request(
      '/organization/accept-invitation',
      { invitationId: id },
      'outsider'
    )
    expect(accept.status).toBe(200)
  })

  it('still accepts single roles and lists of roles from people allowed to grant them', async () => {
    const promote = (role: unknown, as: string) =>
      request(
        '/organization/update-member-role',
        { memberId: memberIds.member, role, organizationId },
        as
      )
    expect((await promote('owner', 'admin')).ok).toBe(false)
    expect((await promote('admin', 'admin')).status).toBe(200)
    expect(await storedRole('member')).toBe('admin')
    expect((await promote(['owner', 'admin'], 'owner')).status).toBe(200)
    expect(await storedRole('member')).toBe('owner,admin')
    const db = await getDb()
    expect(await db.select().from(user)).toHaveLength(5)
    expect((await promote('member', 'owner')).status).toBe(200)
  })

  it('lets owners and admins assign the viewer role and invite viewers', async () => {
    for (const as of ['admin', 'owner']) {
      for (const role of ['viewer', 'member']) {
        const update = await request(
          '/organization/update-member-role',
          { memberId: memberIds.member, role, organizationId },
          as
        )
        expect(update.status).toBe(200)
        expect(await storedRole('member')).toBe(role)
      }
    }
    await signUp('guest')
    const send = (role: string, resend?: boolean) =>
      request(
        '/organization/invite-member',
        { email: 'guest@example.com', role, organizationId, resend },
        'admin'
      )
    const invite = await send('viewer')
    expect(invite.status).toBe(200)
    // Resending keeps the stored role, so it cannot turn a viewer invitation into another one.
    expect((await send('admin', true)).status).toBe(200)
    const { id } = (await invite.json()) as { id: string }
    const accepted = await request('/organization/accept-invitation', { invitationId: id }, 'guest')
    expect(accepted.status).toBe(200)
    const db = await getDb()
    const [joined] = await db
      .select({ role: member.role })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(user.email, 'guest@example.com'))
    expect(joined.role).toBe('viewer')
  })

  it('does not let the last owner become a viewer', async () => {
    const db = await getDb()
    const [owner] = await db.select().from(member).where(eq(member.role, 'owner'))
    for (const as of ['owner', 'admin']) {
      const response = await request(
        '/organization/update-member-role',
        { memberId: owner.id, role: 'viewer', organizationId },
        as
      )
      expect(response.ok).toBe(false)
    }
    expect(await db.select().from(member).where(eq(member.role, 'owner'))).toHaveLength(1)
  })
})
