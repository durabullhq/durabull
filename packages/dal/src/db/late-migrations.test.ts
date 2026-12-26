import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { migrate } from 'drizzle-orm/pglite/migrator'
import { applyLateMigrations } from './late-migrations'

let folder: string
let client: PGlite

async function addMigration(name: string, statements: string) {
  await mkdir(join(folder, name))
  await Bun.write(join(folder, name, 'migration.sql'), statements)
}

async function start() {
  const db = drizzle({ client })
  const late = await applyLateMigrations(db, folder)
  await migrate(db, { migrationsFolder: folder })
  return late
}

async function tables(): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`
  )
  return rows.map((row) => row.name)
}

async function recorded(): Promise<number> {
  const { rows } = await client.query('SELECT 1 FROM drizzle.__drizzle_migrations')
  return rows.length
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'late-migrations-'))
  client = new PGlite()
  await addMigration('20261112140000_base', 'CREATE TABLE base (id int);')
})

afterEach(async () => {
  await client.close()
  await rm(folder, { recursive: true, force: true })
})

describe('migrations merged out of order', () => {
  it('applies one that Drizzle skips, once', async () => {
    await addMigration('20261121120000_second', 'CREATE TABLE second (id int);')
    expect(await start()).toBe(0)

    await addMigration(
      '20261119120000_first',
      'CREATE TABLE first (id int);\n--> statement-breakpoint\nCREATE INDEX first_idx ON first (id);'
    )
    await migrate(drizzle({ client }), { migrationsFolder: folder })
    expect(await tables()).not.toContain('first')

    expect(await start()).toBe(1)
    expect(await tables()).toEqual(['base', 'first', 'second'])
    expect(await start()).toBe(0)
    expect(await recorded()).toBe(3)
  })

  it('applies a skipped one before a newer one that needs it', async () => {
    await addMigration('20261121120000_second', 'CREATE TABLE second (id int);')
    await start()
    await addMigration('20261119120000_first', 'CREATE TABLE first (id int);')
    await addMigration('20261122120000_third', 'ALTER TABLE first ADD COLUMN extra int;')
    expect(await start()).toBe(1)
    expect(await tables()).toEqual(['base', 'first', 'second'])
    expect(await recorded()).toBe(4)
    expect(await start()).toBe(0)
  })

  it('repairs the job ownership table that some installs from source never got', async () => {
    await addMigration('20261124120000_later', 'CREATE TABLE later (id int);')
    await start()
    await addMigration('20261118120000_background_lease', 'CREATE TABLE background_lease (id int);')
    expect(await start()).toBe(1)
    expect(await tables()).toEqual(['background_lease', 'base', 'later'])
  })

  it('leaves nothing to do on a new database', async () => {
    await addMigration('20261119120000_first', 'CREATE TABLE first (id int);')
    await addMigration('20261121120000_second', 'CREATE TABLE second (id int);')
    expect(await start()).toBe(0)
    expect(await recorded()).toBe(3)
  })

  it('never repeats settled history that an old database recorded with another time', async () => {
    await start()
    await client.query('UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 5')
    expect(await start()).toBe(0)
    expect(await recorded()).toBe(1)
  })

  it('undoes a failed one completely, keeps those before it and continues at the next start', async () => {
    await addMigration('20261122120000_last', 'CREATE TABLE last (id int);')
    await start()
    await addMigration('20261119120000_first', 'CREATE TABLE first (id int);')
    await addMigration(
      '20261120120000_broken',
      'CREATE TABLE broken (id int);\n--> statement-breakpoint\nCREATE TABLE base (id int);'
    )
    await expect(start()).rejects.toThrow()
    expect(await tables()).toEqual(['base', 'first', 'last'])

    await Bun.write(
      join(folder, '20261120120000_broken', 'migration.sql'),
      'CREATE TABLE broken (id int);'
    )
    expect(await start()).toBe(1)
    expect(await tables()).toEqual(['base', 'broken', 'first', 'last'])
  })
})

it('runs when the application opens its database', async () => {
  const root = await mkdtemp(join(tmpdir(), 'late-migrations-app-'))
  const migrations = join(root, 'migrations')
  // The application reads the folder's name once, so each start needs a process of its own.
  const startApplication = async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        '--eval',
        `const { closeDb, getDb } = await import(${JSON.stringify(join(import.meta.dir, 'client.ts'))})
         await getDb()
         await closeDb()`,
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: '',
          DURABULL_MIGRATIONS_DIR: migrations,
          DURABULL_PGLITE_DIR: join(root, 'data'),
        },
        stdout: 'ignore',
        stderr: 'pipe',
      }
    )
    const [errors, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    expect({ exitCode, errors: exitCode === 0 ? '' : errors }).toEqual({ exitCode: 0, errors: '' })
  }
  try {
    await cp(join(import.meta.dir, 'migrations'), migrations, { recursive: true })
    await startApplication()

    await mkdir(join(migrations, '20261119000001_merged_late'))
    await Bun.write(
      join(migrations, '20261119000001_merged_late', 'migration.sql'),
      'CREATE TABLE merged_late (id int);'
    )
    await startApplication()

    const database = new PGlite({ dataDir: join(root, 'data') })
    const { rows } = await database.query("SELECT to_regclass('merged_late') IS NOT NULL AS found")
    await database.close()
    expect(rows).toEqual([{ found: true }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it('gives every migration a date of its own, because the date is what identifies it', async () => {
  const names = (await readdir(join(import.meta.dir, 'migrations'))).filter((n) =>
    /^\d{14}_/.test(n)
  )
  expect(new Set(names.map((name) => name.slice(0, 14))).size).toBe(names.length)
})
