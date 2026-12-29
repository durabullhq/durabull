import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { alertCheckCursorRepository, closeDb, redisDiscoveredQueueRepository } from '@durabull/dal'
import { env } from '@durabull/env'
import { createApiApp } from '../app'
import { resetAuthlessStateForTests } from '../lib/authless'
import * as redisModule from '../lib/redis'

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_AUTHLESS?: boolean
  DURABULL_CLOUD?: boolean
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}

const originalAuthless = mutableEnv.DURABULL_AUTHLESS
const originalCloud = mutableEnv.DURABULL_CLOUD
const originalDatabaseUrl = mutableEnv.DATABASE_URL
const originalEnvConnections = mutableEnv.DURABULL_ENV_CONNECTIONS
const originalEncryptionKey = mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR

let tempPgliteDir = ''

interface ConnectionResponseBody {
  connection: {
    id: string
    name: string
    environment: string
    prefix: string
    allowSelfSignedCerts?: boolean
  }
}

describe('connections API', () => {
  beforeEach(async () => {
    tempPgliteDir = await mkdtemp(join(tmpdir(), 'durabull-connections-prefix-'))
    process.env.DURABULL_PGLITE_DIR = tempPgliteDir
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_AUTHLESS = true
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY
    resetAuthlessStateForTests()
    await closeDb()
  })

  it('scopes connection names to their environment on creation and updates', async () => {
    const { app } = await createApiApp({ enableLogging: false })
    const create = (name: string, environment?: string) =>
      app.request('/api/connections', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, environment, url: 'redis://localhost:6379/0' }),
      })
    const update = (id: string, body: { name?: string; environment?: string }) =>
      app.request(`/api/connections/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    const development = await create('Shared Redis')
    expect(development.status).toBe(201)
    const { connection: dev } = (await development.json()) as ConnectionResponseBody
    expect(dev.environment).toBe('development')

    const production = await create('Shared Redis', 'production')
    expect(production.status).toBe(201)
    const { connection: prod } = (await production.json()) as ConnectionResponseBody

    expect((await create('Shared Redis', 'development')).status).toBe(400)
    expect((await create('Shared Redis')).status).toBe(400)
    expect((await create('Shared Redis', 'production')).status).toBe(400)

    // An unchanged name must not conflict with the connection itself.
    expect((await update(dev.id, { name: dev.name })).status).toBe(200)
    expect((await update(dev.id, { environment: 'development' })).status).toBe(200)

    // Moving a connection must validate the destination environment.
    expect((await update(prod.id, { environment: 'development' })).status).toBe(400)
    expect((await update(prod.id, { environment: 'staging' })).status).toBe(200)
    expect((await update(prod.id, { environment: 'production' })).status).toBe(200)

    const other = await create('Other Redis', 'production')
    expect(other.status).toBe(201)
    const { connection: otherConnection } = (await other.json()) as ConnectionResponseBody
    expect((await update(otherConnection.id, { name: dev.name })).status).toBe(400)
    expect(
      (await update(otherConnection.id, { name: dev.name, environment: 'development' })).status
    ).toBe(400)
    expect(
      (await update(otherConnection.id, { name: dev.name, environment: 'staging' })).status
    ).toBe(200)

    // Rejected moves must leave the saved environment intact.
    const saved = await app.request(`/api/connections/${prod.id}`)
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as ConnectionResponseBody).connection.environment).toBe(
      'production'
    )
  })

  afterEach(async () => {
    resetAuthlessStateForTests()
    await closeDb()
    mutableEnv.DATABASE_URL = originalDatabaseUrl
    mutableEnv.DURABULL_AUTHLESS = originalAuthless
    mutableEnv.DURABULL_CLOUD = originalCloud
    mutableEnv.DURABULL_ENV_CONNECTIONS = originalEnvConnections
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = originalEncryptionKey

    if (originalPgliteDir) {
      process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    } else {
      delete process.env.DURABULL_PGLITE_DIR
    }

    if (tempPgliteDir) {
      await rm(tempPgliteDir, { recursive: true, force: true })
      tempPgliteDir = ''
    }
  })

  it('defaults, stores, updates, and preserves BullMQ prefixes', async () => {
    const { app } = await createApiApp({ enableLogging: false })

    const defaultPrefixResponse = await app.request('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Default Prefix Redis',
        url: 'redis://localhost:6379/0',
      }),
    })

    expect(defaultPrefixResponse.status).toBe(201)
    const defaultPrefixBody = (await defaultPrefixResponse.json()) as ConnectionResponseBody
    expect(defaultPrefixBody.connection.prefix).toBe('bull')

    const customPrefixResponse = await app.request('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Custom Prefix Redis',
        url: 'redis://localhost:6379/1',
        prefix: ' tenant-a ',
      }),
    })

    expect(customPrefixResponse.status).toBe(201)
    const customPrefixBody = (await customPrefixResponse.json()) as ConnectionResponseBody
    expect(customPrefixBody.connection.prefix).toBe('tenant-a')

    await redisDiscoveredQueueRepository.upsertConfirmedQueues(
      customPrefixBody.connection.id,
      ['old-prefix-queue'],
      new Date()
    )
    expect(
      await redisDiscoveredQueueRepository.countByConnection(customPrefixBody.connection.id)
    ).toBe(1)

    const updatePrefixResponse = await app.request(
      `/api/connections/${customPrefixBody.connection.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prefix: ' tenant-b ' }),
      }
    )

    expect(updatePrefixResponse.status).toBe(200)
    const updatePrefixBody = (await updatePrefixResponse.json()) as ConnectionResponseBody
    expect(updatePrefixBody.connection.prefix).toBe('tenant-b')
    expect(
      await redisDiscoveredQueueRepository.countByConnection(customPrefixBody.connection.id)
    ).toBe(0)

    const updateNameResponse = await app.request(
      `/api/connections/${customPrefixBody.connection.id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed Custom Prefix Redis' }),
      }
    )

    expect(updateNameResponse.status).toBe(200)
    const updateNameBody = (await updateNameResponse.json()) as ConnectionResponseBody
    expect(updateNameBody.connection.prefix).toBe('tenant-b')
  })

  it('stores and updates allowSelfSignedCerts', async () => {
    const { app } = await createApiApp({ enableLogging: false })

    const createResponse = await app.request('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Heroku Redis',
        url: 'rediss://example.heroku.com:6379',
        allowSelfSignedCerts: true,
      }),
    })

    expect(createResponse.status).toBe(201)
    const createBody = (await createResponse.json()) as ConnectionResponseBody
    expect(createBody.connection.allowSelfSignedCerts).toBe(true)

    const getResponse = await app.request(`/api/connections/${createBody.connection.id}`)
    expect(getResponse.status).toBe(200)
    const getBody = (await getResponse.json()) as {
      connection: { allowSelfSignedCerts: boolean }
    }
    expect(getBody.connection.allowSelfSignedCerts).toBe(true)

    const updateResponse = await app.request(`/api/connections/${createBody.connection.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowSelfSignedCerts: false }),
    })

    expect(updateResponse.status).toBe(200)
    const updateBody = (await updateResponse.json()) as ConnectionResponseBody
    expect(updateBody.connection.allowSelfSignedCerts).toBe(false)
  })

  it('rejects blank prefixes', async () => {
    const { app } = await createApiApp({ enableLogging: false })

    const createResponse = await app.request('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Blank Prefix Redis',
        url: 'redis://localhost:6379/0',
        prefix: '   ',
      }),
    })

    expect(createResponse.status).toBe(400)
  })

  it('closes the cached Redis client when a connection is changed, disabled, or deleted', async () => {
    const closed = spyOn(redisModule, 'closeRedisConnection').mockImplementation(() => {})
    try {
      const { app } = await createApiApp({ enableLogging: false })
      const send = (method: string, path = '', body?: object) =>
        app.request(`/api/connections${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: body && JSON.stringify(body),
        })
      const created = await send('POST', '', { name: 'Closing', url: 'redis://localhost:6379/0' })
      const { connection } = (await created.json()) as ConnectionResponseBody
      const path = `/${connection.id}`

      // Nothing about how to connect changed, so requests in progress keep their client.
      await send('PATCH', path, { name: 'Renamed', url: 'redis://localhost:6379/0' })
      expect(closed).not.toHaveBeenCalled()

      await send('PATCH', path, { url: 'redis://localhost:6379/1' })
      await send('PATCH', path, { allowSelfSignedCerts: true })
      await send('PATCH', path, { enabled: false })
      expect((await send('DELETE', path)).status).toBe(200)
      expect(closed.mock.calls).toEqual(Array.from({ length: 4 }, () => [connection.id]))
    } finally {
      closed.mockRestore()
    }
  })

  it('refuses internal addresses in Durabull Cloud', async () => {
    const { app } = await createApiApp({ enableLogging: false })
    const send = (method: string, path: string, body: object) =>
      app.request(`/api/connections${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const internal = 'redis://10.0.0.5:6379'

    // Saved before Cloud refused such addresses
    const created = await send('POST', '', { name: 'Earlier', url: internal })
    expect(created.status).toBe(201)
    const { connection } = (await created.json()) as ConnectionResponseBody

    mutableEnv.DURABULL_CLOUD = true
    const refused = {
      code: 'internal_address',
      error: expect.stringContaining('private or internal'),
    }
    for (const url of ['redis://127.0.0.1:6379', 'redis://localhost', internal]) {
      const create = await send('POST', '', { name: 'New', url })
      expect(create.status).toBe(400)
      expect(await create.json()).toMatchObject(refused)

      const test = await send('POST', '/test', { url })
      expect(test.status).toBe(400)
      expect(await test.json()).toMatchObject({ success: false, message: refused.error })
    }

    const moved = await send('PATCH', `/${connection.id}`, { url: 'redis://192.168.0.9:6379' })
    expect(moved.status).toBe(400)
    expect(await moved.json()).toMatchObject(refused)
    const renamed = await send('PATCH', `/${connection.id}`, { name: 'Renamed', url: internal })
    expect(renamed.status).toBe(200)

    const publicUrl = 'redis://8.8.8.8:6379'
    expect((await send('PATCH', `/${connection.id}`, { url: publicUrl })).status).toBe(200)
    expect((await send('POST', '', { name: 'Public', url: publicUrl })).status).toBe(201)
  })

  it('clears discovered queues when the connection URL changes', async () => {
    const { app } = await createApiApp({ enableLogging: false })

    const createResponse = await app.request('/api/connections', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'URL Change Redis',
        url: 'redis://localhost:6379/0',
      }),
    })

    expect(createResponse.status).toBe(201)
    const createBody = (await createResponse.json()) as ConnectionResponseBody

    await redisDiscoveredQueueRepository.upsertConfirmedQueues(
      createBody.connection.id,
      ['old-url-queue'],
      new Date()
    )
    expect(await redisDiscoveredQueueRepository.countByConnection(createBody.connection.id)).toBe(1)
    await alertCheckCursorRepository.upsert({
      connectionId: createBody.connection.id,
      queueName: 'old-url-queue',
      lastCheckedAt: new Date(),
      lastFailedCount: 3,
      lastCompletedCount: 4,
    })

    const updateResponse = await app.request(`/api/connections/${createBody.connection.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'redis://localhost:6379/1' }),
    })

    expect(updateResponse.status).toBe(200)
    expect(await redisDiscoveredQueueRepository.countByConnection(createBody.connection.id)).toBe(0)
    // Totals of the old Redis must not be compared with those of the new one.
    expect(await alertCheckCursorRepository.findByConnection(createBody.connection.id)).toEqual([])
  })

  it.each([
    ['the password', { url: 'redis://:new@localhost:6379/0' }, true],
    ['the user and TLS', { url: 'rediss://reader:new@localhost:6379/0' }, true],
    ['the port', { url: 'redis://:old@localhost:6380/0' }, false],
    ['the database', { url: 'redis://:old@localhost:6379/0?db=1' }, false],
    ['the port in the query', { url: 'redis://:old@localhost:6379/0?port=6380' }, false],
    ['the host in the query', { url: 'redis://:old@localhost:6379/0?host=other' }, false],
    ['the socket', { url: 'redis://:old@localhost:6379/0?path=/tmp/redis' }, false],
    ['the key prefix', { url: 'redis://:old@localhost:6379/0?keyPrefix=a' }, false],
    ['a timeout', { url: 'redis://:old@localhost:6379/0?connectTimeout=5000' }, true],
    ['the prefix', { prefix: 'other' }, false],
  ])('after a change of %s, alert rules continue only on the same data', async (_, change, kept) => {
    const { app } = await createApiApp({ enableLogging: false })
    const send = (path: string, method: string, body: unknown) =>
      app.request(`/api/connections${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const created = await send('', 'POST', {
      name: `Rotated ${JSON.stringify(change)}`,
      url: 'redis://:old@localhost:6379/0',
    })
    const connectionId = ((await created.json()) as ConnectionResponseBody).connection.id
    await redisDiscoveredQueueRepository.upsertConfirmedQueues(connectionId, ['q'], new Date())
    await alertCheckCursorRepository.upsert({
      connectionId,
      queueName: 'q',
      lastCheckedAt: new Date(),
      lastFailedCount: 3,
      lastCompletedCount: 4,
    })

    expect((await send(`/${connectionId}`, 'PATCH', change)).status).toBe(200)
    expect(await redisDiscoveredQueueRepository.countByConnection(connectionId)).toBe(0)
    expect(await alertCheckCursorRepository.findByConnection(connectionId)).toHaveLength(
      kept ? 1 : 0
    )
  })
})
