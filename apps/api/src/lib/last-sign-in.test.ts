import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb, getDb, user } from '@durabull/dal'
import { env } from '@durabull/env'
import { eq } from 'drizzle-orm'
import { LAST_SIGN_IN_WRITE_INTERVAL_MS, touchUserLastSignIn } from './last-sign-in'

const mutableEnv = env as { DATABASE_URL?: string; DURABULL_AUTHLESS?: boolean }
const originalDatabaseUrl = mutableEnv.DATABASE_URL
const originalAuthless = mutableEnv.DURABULL_AUTHLESS
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR

const FIRST_VISIT = new Date('2026-12-01T10:00:00.000Z')

let pgliteDir = ''

async function lastSignInAt(id: string) {
  const db = await getDb()
  const [row] = await db
    .select({ lastSignInAt: user.lastSignInAt })
    .from(user)
    .where(eq(user.id, id))
  return row?.lastSignInAt?.toISOString() ?? null
}

function after(ms: number) {
  return new Date(FIRST_VISIT.getTime() + ms)
}

describe('touchUserLastSignIn', () => {
  beforeEach(async () => {
    pgliteDir = await mkdtemp(join(tmpdir(), 'durabull-last-sign-in-'))
    process.env.DURABULL_PGLITE_DIR = pgliteDir
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()

    const db = await getDb()
    await db.insert(user).values([
      { id: 'user-1', name: 'One', email: 'one@example.com' },
      { id: 'user-2', name: 'Two', email: 'two@example.com' },
    ])
  })

  afterEach(async () => {
    await closeDb()
    mutableEnv.DATABASE_URL = originalDatabaseUrl
    mutableEnv.DURABULL_AUTHLESS = originalAuthless
    if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(pgliteDir, { recursive: true, force: true })
  })

  it('writes the first visit and visits after the interval, but not those in between', async () => {
    await touchUserLastSignIn('user-1', FIRST_VISIT)
    expect(await lastSignInAt('user-1')).toBe(FIRST_VISIT.toISOString())

    await touchUserLastSignIn('user-1', after(LAST_SIGN_IN_WRITE_INTERVAL_MS - 1000))
    expect(await lastSignInAt('user-1')).toBe(FIRST_VISIT.toISOString())

    const later = after(LAST_SIGN_IN_WRITE_INTERVAL_MS + 1000)
    await touchUserLastSignIn('user-1', later)
    expect(await lastSignInAt('user-1')).toBe(later.toISOString())
  })

  it('leaves other users alone', async () => {
    await touchUserLastSignIn('user-1', FIRST_VISIT)

    expect(await lastSignInAt('user-2')).toBeNull()
  })

  it('writes nothing without a signed-in user or in authless mode', async () => {
    await touchUserLastSignIn(undefined, FIRST_VISIT)
    mutableEnv.DURABULL_AUTHLESS = true
    await touchUserLastSignIn('user-1', FIRST_VISIT)

    expect(await lastSignInAt('user-1')).toBeNull()
  })
})
