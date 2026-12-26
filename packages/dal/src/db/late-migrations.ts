import { type SQL, sql } from 'drizzle-orm'
import { readMigrationFiles } from 'drizzle-orm/migrator'

/**
 * Drizzle applies only migrations dated after the newest one in the database. When two branches
 * are merged in the other order than their dates, the older one would be skipped for good and
 * without a word. This finds those and applies them.
 *
 * Only migrations dated after this one are considered. Earlier history is settled, and some old
 * databases recorded it with other times or hashes, so it must never look unapplied here.
 */
export const LATE_MIGRATIONS_SINCE = Date.UTC(2026, 10, 18, 12, 0, 0)

interface MigrationSession {
  execute: (query: SQL) => PromiseLike<unknown>
}

interface MigrationDatabase extends MigrationSession {
  transaction: (run: (tx: MigrationSession) => Promise<void>) => Promise<void>
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return (result as { rows?: Array<Record<string, unknown>> }).rows ?? []
}

/** Call right after Drizzle's own `migrate`, under the same migration lock. */
export async function applyLateMigrations(
  database: unknown,
  migrationsFolder: string
): Promise<number> {
  const db = database as MigrationDatabase
  const recent = readMigrationFiles({ migrationsFolder }).filter(
    (migration) => migration.folderMillis > LATE_MIGRATIONS_SINCE
  )
  if (recent.length === 0) return 0

  const applied = rowsOf(
    await db.execute(
      sql`SELECT created_at FROM drizzle.__drizzle_migrations WHERE created_at > ${LATE_MIGRATIONS_SINCE}`
    )
  )
  // By date and not by hash: a checkout with other line endings has other hashes.
  const dates = new Set(applied.map((row) => Number(row.created_at)))
  const late = recent.filter((migration) => !dates.has(migration.folderMillis))

  // One transaction each, so a failure leaves the ones before it recorded and the next start
  // continues from there.
  for (const migration of late) {
    await db.transaction(async (tx) => {
      for (const statement of migration.sql) await tx.execute(sql.raw(statement))
      await tx.execute(
        sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${migration.hash}, ${migration.folderMillis})`
      )
    })
    console.log(
      `🧩 Applied a migration merged out of order: ${new Date(migration.folderMillis).toISOString()}`
    )
  }
  return late.length
}
