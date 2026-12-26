import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { CONNECTOR_REDIS_URL } from '@durabull/utils/connector-url'
import { eq, sql } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { validateRedisUrlForEnvironment } from '../db/redis-url-validation'
import { billingResourceSuspension } from '../db/schemas/billing/schema'
import { organization } from '../db/schemas/organization/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { connectorInstance, redisConnector } from '../db/schemas/redis-connector/schema'
import { TEST_DATABASES } from '../test-databases'
import { redisConnectionRepository } from './redis-connection'
import { redisConnectorRepository } from './redis-connector'

const ORG = 'redis-connector-org'
const HASH = 'a'.repeat(43)
const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR

describe.each(TEST_DATABASES)('private connections on $database', ({ url }) => {
  let directory = ''

  const create = (name: string) =>
    redisConnectorRepository.create(
      {
        name,
        environment: 'development',
        prefix: 'bull',
        isDefault: false,
        organizationId: ORG,
      },
      () => HASH
    )

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-redis-connector-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = url
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
    await closeDb()
  })

  beforeEach(async () => {
    const db = await getDb()
    await db.delete(connectorInstance)
    await db.delete(organization).where(eq(organization.id, ORG))
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: 'Org', slug: ORG, createdAt: now, updatedAt: now })
  })

  afterAll(async () => {
    const db = await getDb()
    await db.delete(connectorInstance)
    await db.delete(organization).where(eq(organization.id, ORG))
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalDir) process.env.DURABULL_PGLITE_DIR = originalDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(directory, { recursive: true, force: true })
  })

  it('stores the fixed address encrypted, so an older release only sees a dead host', async () => {
    const connection = await create('One')
    const db = await getDb()
    const [row] = await db
      .select()
      .from(redisConnection)
      .where(eq(redisConnection.id, connection.id))
    expect(row?.url).not.toContain('connector.invalid')
    const read = await redisConnectionRepository.findByIdUnsafe(connection.id)
    expect(read?.url).toBe(CONNECTOR_REDIS_URL)
    expect(new URL(CONNECTOR_REDIS_URL).hostname.endsWith('.invalid')).toBe(true)
    expect(validateRedisUrlForEnvironment(CONNECTOR_REDIS_URL).valid).toBe(false)
  })

  it('leaves no connection behind when the token cannot be stored', async () => {
    await expect(
      redisConnectorRepository.create(
        {
          name: 'Broken',
          environment: 'development',
          prefix: 'bull',
          isDefault: false,
          organizationId: ORG,
        },
        () => {
          throw new Error('no')
        }
      )
    ).rejects.toThrow('no')
    expect(await redisConnectionRepository.findAll(ORG)).toEqual([])
  })

  it('gives access only to connections with a token that still use the connector', async () => {
    const [one, two, three] = [await create('One'), await create('Two'), await create('Three')]
    const ids = [one.id, two.id, three.id]
    expect((await redisConnectorRepository.findAccess(ids)).length).toBe(3)
    expect(await redisConnectorRepository.findAccess([])).toEqual([])

    await redisConnectorRepository.setTokenHash(two.id, null)
    // What an older release, which knows nothing of connectors, could do with the connection.
    await redisConnectionRepository.update(three.id, ORG, { url: 'redis://example.com:6379' })
    const access = await redisConnectorRepository.findAccess(ids)
    expect(access).toEqual([
      {
        connectionId: one.id,
        organizationId: ORG,
        tokenHash: HASH,
        enabled: true,
        suspended: false,
      },
    ])
  })

  it('reports disabled and suspended connections', async () => {
    const { id } = await create('One')
    const db = await getDb()
    await redisConnectionRepository.update(id, ORG, { enabled: false })
    await db.insert(billingResourceSuspension).values({
      organizationId: ORG,
      resourceKind: 'connection',
      resourceId: id,
      reason: 'test',
    } as never)
    expect(await redisConnectorRepository.findAccess([id])).toMatchObject([
      { enabled: false, suspended: true },
    ])
  })

  it('is scoped to the organization and goes with its connection', async () => {
    const { id } = await create('One')
    expect((await redisConnectorRepository.find(id, ORG))?.tokenHash).toBe(HASH)
    expect(await redisConnectorRepository.find(id, 'other')).toBeNull()
    const db = await getDb()
    await db.delete(redisConnection).where(eq(redisConnection.id, id))
    expect(
      await db.select().from(redisConnector).where(eq(redisConnector.connectionId, id))
    ).toEqual([])
    expect(await redisConnectorRepository.findAccess([id])).toEqual([])
  })

  it('remembers the last contact and keeps the version when only the time changes', async () => {
    const { id } = await create('One')
    expect((await redisConnectorRepository.find(id, ORG))?.lastSeenAt).toBeNull()
    await redisConnectorRepository.markSeen([id], '1.2.3')
    await redisConnectorRepository.markSeen([id])
    const connector = await redisConnectorRepository.find(id, ORG)
    expect(connector?.connectorVersion).toBe('1.2.3')
    expect(Math.abs(Date.now() - (connector?.lastSeenAt?.getTime() ?? 0))).toBeLessThan(60_000)
  })

  it('lists running instances and forgets ones that crashed', async () => {
    const [old, next] = [crypto.randomUUID(), crypto.randomUUID()]
    await redisConnectorRepository.heartbeat(old)
    await redisConnectorRepository.heartbeat(next)
    await redisConnectorRepository.announceChange(old)
    const byId = new Map(
      (await redisConnectorRepository.listInstances(next)).map((row) => [row.id, row.revision])
    )
    expect(byId.size).toBe(2)
    expect(byId.get(next)).not.toBe(byId.get(old))

    const db = await getDb()
    await db
      .update(connectorInstance)
      .set({ seenAt: sql`now() - interval '2 minutes'` })
      .where(eq(connectorInstance.id, old))
    expect((await redisConnectorRepository.listInstances(next)).map(({ id }) => id)).toEqual([next])
    await redisConnectorRepository.heartbeat(next)
    expect((await db.select().from(connectorInstance)).length).toBe(1)
    await redisConnectorRepository.removeInstance(next)
    expect(await redisConnectorRepository.listInstances(next)).toEqual([])
  })

  it('always tells an instance its own revision, however many there are', async () => {
    const ids = Array.from({ length: 20 }, () => crypto.randomUUID())
    for (const id of ids) await redisConnectorRepository.heartbeat(id)
    for (const id of ids) {
      const instances = await redisConnectorRepository.listInstances(id)
      expect(instances[0]?.id).toBe(id)
      expect(instances.length).toBe(16)
    }
    for (const id of ids) await redisConnectorRepository.removeInstance(id)
  })
})
