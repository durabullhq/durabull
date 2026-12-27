import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { env } from '@durabull/env'
import { eq } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { organization, redisConnection } from '../db/schemas'
import { alertRuleRepository } from './alert-rule'

/**
 * PGlite has one connection, so only PostgreSQL shows whether parallel sessions
 * agree on one rule. Opt in with DURABULL_TEST_POSTGRES_URL pointing at a
 * disposable database.
 */
const postgresUrl = process.env.DURABULL_TEST_POSTGRES_URL
const describePostgres = postgresUrl ? describe : describe.skip
const mutableEnv = env as { DATABASE_URL?: string; DATABASE_MIGRATION_URL?: string }
const original = {
  DATABASE_URL: mutableEnv.DATABASE_URL,
  DATABASE_MIGRATION_URL: mutableEnv.DATABASE_MIGRATION_URL,
}
const ORG = `pg-alert-rule-${Date.now()}`

describePostgres('alert rules on PostgreSQL', () => {
  beforeAll(async () => {
    mutableEnv.DATABASE_URL = postgresUrl
    mutableEnv.DATABASE_MIGRATION_URL = undefined
    await closeDb()
    const db = await getDb()
    await db.insert(organization).values({ id: ORG, name: 'PG', slug: ORG })
  })

  afterAll(async () => {
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    await closeDb()
    Object.assign(mutableEnv, original)
  })

  it('creates each suggested rule once under 20 parallel sessions', async () => {
    const db = await getDb()
    const [connection] = await db
      .insert(redisConnection)
      .values({ name: 'c', url: 'redis://localhost:6379', organizationId: ORG })
      .returning()
    const types = ['failure_threshold', 'workers_missing'] as const
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => {
        const type = types[index % 2]
        return alertRuleRepository.createIfMissing(
          { organizationId: ORG, connectionId: connection.id, name: type, type, config: {} },
          (rule) => rule.type === type
        )
      })
    )
    expect(results.filter((result) => result.created)).toHaveLength(2)
    expect(await alertRuleRepository.countByConnection(connection.id, ORG)).toBe(2)
  })
})
