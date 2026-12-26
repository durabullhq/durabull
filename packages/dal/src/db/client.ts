import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { env } from '@durabull/env'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzleNodePg, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate as migrateNodePg } from 'drizzle-orm/node-postgres/migrator'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import pg from 'pg'
import { shouldUseEnvConnections, syncEnvConnectionsForOrganization } from './env-redis-connections'
import { applyLateMigrations } from './late-migrations'
import { withMigrationLock } from './migration-lock'
import * as schema from './schemas'
import { organization } from './schemas/organization/schema'
import { relations } from './schemas/relations'

// Get the directory of this file to resolve paths relative to the dal package
const __dirname = dirname(fileURLToPath(import.meta.url))
const migrationsDir = process.env.DURABULL_MIGRATIONS_DIR?.trim() || join(__dirname, './migrations')
export type Database = NodePgDatabase<typeof schema>

export type DatabaseMode = 'postgres' | 'pglite'

// Internal state
let db: Database | null = null
let pgPool: pg.Pool | null = null
let pgLockPool: pg.Pool | null = null
let pgliteClient: PGlite | null = null
let initialized = false
let initializationPromise: Promise<Database> | null = null

export function getDatabaseMode(): DatabaseMode {
  return env.DATABASE_URL ? 'postgres' : 'pglite'
}

function getPgliteDataDir(): string {
  const override = process.env.DURABULL_PGLITE_DIR?.trim()
  if (override) return override
  return join(process.cwd(), 'data', 'pglite')
}

/** Local Docker / dev Postgres: disable SSL so pg does not negotiate TLS and drop the connection. */
function shouldDisableSslForPostgresUrl(connectionString: string): boolean {
  try {
    const u = new URL(connectionString)
    const host = u.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '::1'
  } catch {
    return false
  }
}

/**
 * Get or create the database instance.
 * Uses lazy initialization to avoid creating the connection until needed.
 * Automatically runs migrations on first connection.
 */
export async function getDb(): Promise<Database> {
  if (db && initialized) return db
  if (initializationPromise) return initializationPromise

  initializationPromise = (async () => {
    const dbMode = getDatabaseMode()

    if (dbMode === 'postgres') {
      const connectionString = env.DATABASE_URL
      if (!connectionString) {
        throw new Error('DATABASE_URL is required for PostgreSQL mode.')
      }

      pgPool = new pg.Pool({
        connectionString,
        ...(shouldDisableSslForPostgresUrl(connectionString) ? { ssl: false } : {}),
        // Reconnecting takes several round trips, so somebody who reads a page for half a
        // minute should not pay for them again on the next click. The default is 10 seconds.
        idleTimeoutMillis: 60_000,
        keepAlive: true,
      })
      // The pool replaces a connection the server closed; without a listener it would throw.
      pgPool.on('error', (error) => {
        console.warn('🐘 Lost an idle PostgreSQL connection:', error.message)
      })
      const pgDb = drizzleNodePg({ client: pgPool, schema, relations })

      try {
        console.log('🐘 Connecting to PostgreSQL...')
        // The migration lock is a session lock, so it needs a real session. A
        // transaction-mode pooler behind DATABASE_URL can route the lock and
        // its unlock to different backends; DATABASE_MIGRATION_URL lets
        // migrations use a direct connection instead.
        const migrationUrl = env.DATABASE_MIGRATION_URL
        const migrationPool = migrationUrl
          ? new pg.Pool({
              connectionString: migrationUrl,
              ...(shouldDisableSslForPostgresUrl(migrationUrl) ? { ssl: false } : {}),
              max: 1,
            })
          : null
        try {
          const migrationLockClient = await (migrationPool ?? pgPool).connect()
          await withMigrationLock(migrationLockClient, async () => {
            // Run on the lock-owning session so connection loss cannot release
            // the lock while a different pool connection continues migrating.
            const migrationDb = drizzleNodePg({ client: migrationLockClient, schema, relations })
            await migrateNodePg(migrationDb, { migrationsFolder: migrationsDir })
            await applyLateMigrations(migrationDb, migrationsDir)
          })
        } finally {
          await migrationPool?.end().catch(() => {})
        }

        if (shouldUseEnvConnections()) {
          const orgs = await pgDb.select({ id: organization.id }).from(organization)
          for (const org of orgs) {
            await syncEnvConnectionsForOrganization(pgDb, org.id)
          }
        }

        console.log('✅ Database migrations applied')
        db = pgDb
        initialized = true
        return pgDb
      } catch (error) {
        await pgPool.end().catch(() => {})
        pgPool = null
        throw error
      }
    }

    const dataDir = getPgliteDataDir()
    await mkdir(dataDir, { recursive: true })
    pgliteClient = new PGlite({ dataDir })
    const pgliteDb = drizzlePglite({ client: pgliteClient, schema, relations })

    try {
      console.log(`🪶 Using PGlite at ${dataDir}`)
      await migratePglite(pgliteDb, { migrationsFolder: migrationsDir })
      await applyLateMigrations(pgliteDb, migrationsDir)

      if (shouldUseEnvConnections()) {
        const orgs = await pgliteDb.select({ id: organization.id }).from(organization)
        for (const org of orgs) {
          await syncEnvConnectionsForOrganization(pgliteDb as unknown as Database, org.id)
        }
      }

      console.log('✅ Database migrations applied')
      db = pgliteDb as unknown as Database
      initialized = true
      return db
    } catch (error) {
      await pgliteClient.close().catch(() => {})
      pgliteClient = null
      throw error
    }
  })()

  try {
    return await initializationPromise
  } finally {
    initializationPromise = null
  }
}

/**
 * Get the PostgreSQL pool for raw queries.
 */
export async function getPgPool(): Promise<pg.Pool> {
  if (!db) {
    await getDb()
  }

  if (!pgPool) {
    throw new Error('PostgreSQL pool is not available when using PGlite.')
  }

  return pgPool
}

/** Upper bound on connections held for session-level advisory locks. */
const LOCK_POOL_MAX = 4

/**
 * A separate small pool for clients that only hold session-level advisory
 * locks. Work done while a lock is held uses the main pool, so lock holders can
 * never exhaust the connections that work needs (which would deadlock).
 */
export async function getPgLockPool(): Promise<pg.Pool> {
  await getPgPool()
  if (!pgLockPool) {
    const connectionString = env.DATABASE_URL as string
    pgLockPool = new pg.Pool({
      connectionString,
      ...(shouldDisableSslForPostgresUrl(connectionString) ? { ssl: false } : {}),
      max: LOCK_POOL_MAX,
      idleTimeoutMillis: 30_000,
    })
  }
  return pgLockPool
}

/**
 * Close the database connection.
 */
export async function closeDb(): Promise<void> {
  if (initializationPromise) {
    await initializationPromise.catch(() => {})
  }
  if (pgLockPool) {
    await pgLockPool.end()
    pgLockPool = null
  }
  if (pgPool) {
    await pgPool.end()
    pgPool = null
  }

  if (pgliteClient && typeof pgliteClient.close === 'function') {
    await pgliteClient.close()
    pgliteClient = null
  }

  db = null
  initialized = false
  initializationPromise = null
}
