import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Auth } from '@durabull/auth'
import {
  closeDb,
  eq,
  getDb,
  member,
  organization,
  redisConnectionRepository,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { Hono } from 'hono'
import { createRequireAuthMiddleware, createSessionMiddleware, requireOrganization } from './auth'
import { createConnectionMiddleware } from './connection'

const mutableEnv = env as { DATABASE_URL?: string; DURABULL_REDIS_URL_ENCRYPTION_KEY?: string }
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
const USER = 'user-1'
let tempDir = ''
let connectionId = ''

/** The session keeps naming this organization, whatever happens to the membership. */
function sessionFor(activeOrganizationId: string | null): Auth {
  return {
    api: {
      getSession: async () => ({ user: { id: USER }, session: { activeOrganizationId } }),
    },
  } as unknown as Auth
}

function appFor(activeOrganizationId: string | null) {
  const auth = sessionFor(activeOrganizationId)
  return new Hono()
    .use('/session', createSessionMiddleware(auth), requireOrganization)
    .use('/required', createRequireAuthMiddleware(auth), requireOrganization)
    .use('/c/:connectionId/*', createConnectionMiddleware(auth))
    .all('*', (c) => c.json({ organizationId: c.get('organizationId') }))
}

const paths = () => ['/session', '/required', `/c/${connectionId}/queues`]

async function statuses(activeOrganizationId: string | null) {
  const app = appFor(activeOrganizationId)
  return Promise.all(paths().map(async (path) => (await app.request(path)).status))
}

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'durabull-removed-member-'))
  process.env.DURABULL_PGLITE_DIR = tempDir
  mutableEnv.DATABASE_URL = ''
  mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
  const db = await getDb()
  await db.insert(user).values({ id: USER, name: 'Ada', email: 'ada@example.test' })
  await db.insert(organization).values([
    { id: 'org-a', name: 'A', slug: 'a', createdAt: new Date() },
    { id: 'org-b', name: 'B', slug: 'b', createdAt: new Date() },
  ])
  const connection = await redisConnectionRepository.create({
    organizationId: 'org-a',
    name: 'Main',
    url: 'redis://127.0.0.1:6379',
  })
  connectionId = connection.id
})

beforeEach(async () => {
  const db = await getDb()
  await db.delete(member)
  await db.insert(member).values([
    { id: 'm-a', organizationId: 'org-a', userId: USER, role: 'member', createdAt: new Date() },
    { id: 'm-b', organizationId: 'org-b', userId: USER, role: 'owner', createdAt: new Date() },
  ])
})

afterAll(async () => {
  await closeDb()
  Object.assign(mutableEnv, original)
  if (originalPgliteDir === undefined) delete process.env.DURABULL_PGLITE_DIR
  else process.env.DURABULL_PGLITE_DIR = originalPgliteDir
  await rm(tempDir, { recursive: true, force: true })
})

describe('a session that outlives the membership', () => {
  it('lets a member through on every kind of route', async () => {
    expect(await statuses('org-a')).toEqual([200, 200, 200])
  })

  it('is refused from the first request after the removal', async () => {
    const db = await getDb()
    await db.delete(member).where(eq(member.id, 'm-a'))
    expect(await statuses('org-a')).toEqual([403, 403, 403])
    for (const path of paths()) {
      const response = await appFor('org-a').request(path)
      expect(await response.json()).toMatchObject({ code: 'not_a_member' })
    }
  })

  it('keeps access to the other organizations of the same person', async () => {
    const db = await getDb()
    await db.delete(member).where(eq(member.id, 'm-a'))
    const response = await appFor('org-b').request('/session')
    expect(await response.json()).toEqual({ organizationId: 'org-b' })
  })

  it('works again when the person is invited back', async () => {
    const db = await getDb()
    await db.delete(member).where(eq(member.id, 'm-a'))
    await db.insert(member).values({
      id: 'm-a2',
      organizationId: 'org-a',
      userId: USER,
      role: 'member',
      createdAt: new Date(),
    })
    expect(await statuses('org-a')).toEqual([200, 200, 200])
  })

  it('asks for an organization when none is active', async () => {
    expect(await statuses(null)).toEqual([403, 403, 403])
  })
})
