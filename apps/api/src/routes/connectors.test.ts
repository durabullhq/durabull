import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLANS } from '@durabull/billing'
import {
  alertCheckCursor,
  alertEvent,
  alertRuleRepository,
  billingRepository,
  closeDb,
  getDb,
  organization,
  redisConnection,
  redisConnectionRepository,
  redisConnectorRepository,
  redisDiscoveredQueueRepository,
  sql,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { CONNECTOR_REDIS_URL } from '@durabull/utils/connector-url'
import { createApiApp } from '../app'
import * as entitlements from '../billing/entitlements'
import { allocateCapacity } from '../billing/suspension'
import { startConnectorGateway } from '../connector'
import { connectorHub } from '../connector/hub'
import { fakeRedis, runConnector, runGateway, until } from '../connector/testing'
import { __alertMonitorTestUtils } from '../lib/alert-monitor'
import { AUTHLESS_ORG_ID, resetAuthlessStateForTests } from '../lib/authless'
import { closeRedisConnection, getQueue, getRedis, RedisUnavailableError } from '../lib/redis'

const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_AUTHLESS?: boolean
  DURABULL_CONNECTOR_ENABLED?: boolean | string[]
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const originalEnv = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
const originalStartupGrace = connectorHub.limits.startupGraceMs
const originalPause = connectorHub.limits.pauseMs
let directory = ''

const cleanup: Array<() => unknown> = []

type App = Awaited<ReturnType<typeof createApiApp>>['app']
let app: App

async function call(method: string, path: string, body?: unknown) {
  const response = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  // biome-ignore lint/suspicious/noExplicitAny: every caller asserts on what it reads
  let json: Record<string, any> = {}
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: response.status, headers: response.headers, text, json }
}

async function create(name = 'Private'): Promise<{ id: string; token: string }> {
  const { status, json } = await call('POST', '/connectors', { name })
  expect(status).toBe(201)
  return { id: json.connection.id, token: json.token }
}

const stateOf = async (id: string) =>
  (await call('GET', `/connectors/${id}`)).json.connector.state as string

/** A gateway on the real repository and the hub the Redis client code uses. */
async function gateway(isSuspended: (id: string) => Promise<boolean> = async () => false) {
  const running = await runGateway(redisConnectorRepository, {
    hub: connectorHub,
    shared: false,
    isSuspended,
  })
  cleanup.push(() => running.stop())
  return running
}

async function online(
  url: string,
  id: string,
  token: string,
  answer?: Parameters<typeof fakeRedis>[0]
) {
  const redis = await fakeRedis(answer)
  const { connector, log } = runConnector(url, token, redis.url)
  cleanup.push(
    () => redis.close(),
    () => connector.stop()
  )
  await until(() => connectorHub.isOnline(id), 'connector online')
  return { redis, connector, log }
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-connectors-'))
  process.env.DURABULL_PGLITE_DIR = directory
  await closeDb()
})

beforeEach(async () => {
  Object.assign(mutableEnv, {
    DATABASE_URL: undefined,
    DURABULL_AUTHLESS: true,
    DURABULL_CONNECTOR_ENABLED: true,
    DURABULL_ENV_CONNECTIONS: false,
    DURABULL_REDIS_URL_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
  })
  connectorHub.limits.startupGraceMs = 0
  connectorHub.limits.pauseMs = 100
  const db = await getDb()
  await db.execute(sql`DELETE FROM organization`)
  resetAuthlessStateForTests()
  app = (await createApiApp({ enableLogging: false })).app
})

afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
  for (const key of Object.keys(mutableEnv)) {
    if (!(key in originalEnv)) delete (mutableEnv as Record<string, unknown>)[key]
  }
  Object.assign(mutableEnv, originalEnv)
  connectorHub.limits.startupGraceMs = originalStartupGrace
  connectorHub.limits.pauseMs = originalPause
})

afterAll(async () => {
  resetAuthlessStateForTests()
  await closeDb()
  if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
  else delete process.env.DURABULL_PGLITE_DIR
  await rm(directory, { recursive: true, force: true })
})

describe('private connections API', () => {
  it('shows the token once and stores only its hash', async () => {
    const response = await call('POST', '/connectors', { name: 'Private', prefix: 'jobs' })
    expect(response.status).toBe(201)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const { connection, token } = response.json
    expect(token).toMatch(/^dbrc_[0-9a-f-]{36}_[\w-]{43}$/)
    expect(token).toContain(connection.id)

    const secret = token.slice(-43)
    const db = await getDb()
    const tokens = await db.execute(sql`SELECT * FROM redis_connector`)
    expect(JSON.stringify(tokens)).toContain(connection.id)
    const rows = [tokens, await db.select().from(redisConnection)]
    expect(JSON.stringify(rows)).not.toContain(secret)

    for (const path of [
      '/connections',
      `/connections/${connection.id}`,
      `/connectors/${connection.id}`,
    ]) {
      const { status, text } = await call('GET', path)
      expect(status).toBe(200)
      expect(text).not.toContain(secret)
      expect(text).not.toContain('connector.invalid')
      expect(text).not.toContain('tokenHash')
    }
    const { json } = await call('GET', `/connections/${connection.id}`)
    expect(json.connection).toMatchObject({ kind: 'connector', url: null, prefix: 'jobs' })
  })

  it('refuses a name that is taken, and the internal address as a normal URL', async () => {
    await create('Same')
    expect((await call('POST', '/connectors', { name: 'Same' })).status).toBe(400)
    expect((await call('POST', '/connectors', { name: ' ' })).status).toBe(400)
    const body = { name: 'Other', url: CONNECTOR_REDIS_URL }
    expect((await call('POST', '/connections', body)).status).toBe(400)
    const direct = await call('POST', '/connections', { name: 'Direct', url: 'redis://localhost' })
    expect(direct.status).toBe(201)
    const id = direct.json.connection.id
    expect((await call('PATCH', `/connections/${id}`, { url: CONNECTOR_REDIS_URL })).status).toBe(
      400
    )
    // And the endpoints for private connections do not touch a normal one.
    for (const action of ['rotate', 'revoke', 'check']) {
      expect((await call('POST', `/connectors/${id}/${action}`)).status).toBe(404)
    }
  })

  it('does not let a private connection be given an address, but everything else', async () => {
    const { id } = await create()
    expect((await call('PATCH', `/connections/${id}`, { url: 'redis://localhost' })).status).toBe(
      400
    )
    const renamed = await call('PATCH', `/connections/${id}`, { name: 'New', prefix: 'other' })
    expect(renamed.status).toBe(200)
    expect((await redisConnectionRepository.findByIdUnsafe(id))?.url).toBe(CONNECTOR_REDIS_URL)
  })

  it('does not know connections of another organization', async () => {
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: 'other', name: 'Other', slug: 'other', createdAt: now, updatedAt: now })
    const foreign = await redisConnectorRepository.create(
      {
        name: 'Foreign',
        environment: 'production',
        prefix: 'bull',
        isDefault: false,
        organizationId: 'other',
      },
      () => 'h'.repeat(43)
    )
    expect((await call('GET', `/connectors/${foreign.id}`)).status).toBe(404)
    for (const action of ['rotate', 'revoke', 'check']) {
      expect((await call('POST', `/connectors/${foreign.id}/${action}`)).status).toBe(404)
    }
    expect((await redisConnectorRepository.find(foreign.id, 'other'))?.tokenHash).toBe(
      'h'.repeat(43)
    )
    expect(await redisConnectorRepository.find(foreign.id, AUTHLESS_ORG_ID)).toBeNull()
  })

  it('uses a connection slot like any other connection', async () => {
    const capacity = spyOn(entitlements, 'assertCapacity').mockRejectedValue(new Error('full'))
    try {
      expect((await call('POST', '/connectors', { name: 'Too many' })).status).toBe(500)
      expect(capacity).toHaveBeenCalledWith(AUTHLESS_ORG_ID, 'connections.enabled')
      expect(await (await getDb()).select().from(redisConnection)).toEqual([])
    } finally {
      capacity.mockRestore()
    }
    const { id } = await create()
    const { connections } = await billingRepository.listCapacityCandidates(AUTHLESS_ORG_ID)
    expect(connections.map((connection) => connection.id)).toEqual([id])
  })

  it('cannot be managed when connections come from the environment', async () => {
    mutableEnv.DURABULL_ENV_CONNECTIONS = true
    expect((await call('POST', '/connectors', { name: 'Private' })).status).toBe(403)
  })

  it('exists only for the organizations the switch names', async () => {
    mutableEnv.DURABULL_CONNECTOR_ENABLED = ['another', AUTHLESS_ORG_ID]
    expect((await call('GET', '/app/config')).json).toMatchObject({
      connectors: true,
      connectorsByOrganization: true,
    })
    const { id } = await create()
    expect((await call('GET', `/connectors/${id}`)).status).toBe(200)

    mutableEnv.DURABULL_CONNECTOR_ENABLED = ['another']
    expect((await call('GET', '/app/config')).json.connectors).toBe(false)
    expect((await call('GET', `/connectors/${id}`)).status).toBe(404)
    expect((await call('POST', '/connectors', { name: 'Second' })).status).toBe(404)
  })

  it('changes nothing for others while the switch is off', async () => {
    mutableEnv.DURABULL_CONNECTOR_ENABLED = undefined
    const timers = [spyOn(globalThis, 'setInterval'), spyOn(globalThis, 'setTimeout')]
    expect(await startConnectorGateway()).toBeNull()
    for (const timer of timers) {
      expect(timer).not.toHaveBeenCalled()
      timer.mockRestore()
    }
    expect(connectorHub.size).toBe(0)

    app = (await createApiApp({ enableLogging: false })).app
    // Before the first request, because no route can be added after it.
    app.get('/closed/:kind', (c) => {
      const isPrivate = c.req.param('kind') === 'private'
      c.set('connectionUrl', isPrivate ? CONNECTOR_REDIS_URL : 'redis://127.0.0.1:6379')
      throw new Error('Connection is closed.')
    })
    const log = spyOn(console, 'error').mockImplementation(() => {})
    const direct = await app.request('/closed/direct')
    expect([direct.status, await direct.json()]).toEqual([
      500,
      {
        error: 'Internal server error',
        message: 'An unexpected error occurred while processing this request.',
      },
    ])
    expect(log.mock.calls[0]?.[0]).toBe('[api] Unhandled error:')
    expect((await app.request('/closed/private')).status).toBe(503)
    log.mockRestore()

    await call('POST', '/connections', { name: 'Direct', url: 'redis://127.0.0.1:6379' })
    const { connections } = (await call('GET', '/connections')).json
    expect(connections).toHaveLength(1)
    expect(connections[0]).not.toHaveProperty('kind')
    expect(
      (await call('GET', `/connections/${connections[0].id}`)).json.connection
    ).not.toHaveProperty('kind')
    // The same answer as for an address that never existed.
    for (const method of ['GET', 'POST', 'DELETE']) {
      const [off, unknown] = [
        await call(method, '/connectors', method === 'GET' ? undefined : {}),
        await call(method, '/never-existed', method === 'GET' ? undefined : {}),
      ]
      expect([off.status, off.text]).toEqual([unknown.status, unknown.text])
    }
  })

  it('does not exist while the switch is off', async () => {
    const { id } = await create()
    mutableEnv.DURABULL_CONNECTOR_ENABLED = false
    app = (await createApiApp({ enableLogging: false })).app
    const config = (await call('GET', '/app/config')).json
    expect(Object.keys(config).filter((key) => key.startsWith('connector'))).toEqual([])
    expect((await call('GET', `/connectors/${id}`)).status).toBe(404)
    expect((await call('POST', '/connectors', { name: 'Private' })).status).toBe(404)
    // A connection from before is unreachable. Nothing is dialled and nothing breaks.
    const queues = await call('GET', `/c/${id}/queues/emails/jobs`)
    expect(queues.status).toBe(503)
    expect(queues.json.code).toBe('connector_offline')
  })
})

describe('private connections with a connector', () => {
  it('goes from waiting to online to a new token to revoked', async () => {
    const { url } = await gateway()
    const { id, token } = await create()
    expect(await stateOf(id)).toBe('waiting')
    expect((await call('POST', `/connectors/${id}/check`)).json).toMatchObject({
      ok: false,
      code: 'connector_offline',
    })

    const first = await online(url, id, token)
    expect(await stateOf(id)).toBe('online')
    expect((await call('POST', `/connectors/${id}/check`)).json.ok).toBe(true)
    await until(() => first.log.length > 0, 'log')
    const { connector } = (await call('GET', `/connectors/${id}`)).json
    expect(connector.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(connector.lastSeenAt).toBeTruthy()

    const rotated = await call('POST', `/connectors/${id}/rotate`)
    expect(rotated.headers.get('cache-control')).toBe('no-store')
    expect(connectorHub.isOnline(id)).toBe(false)
    expect(await stateOf(id)).toBe('reconnecting')
    await until(() => first.log.some((line) => line.includes('not valid')), 'old token refused')
    first.connector.stop()

    await online(url, id, rotated.json.token)
    expect(await stateOf(id)).toBe('online')
    expect((await call('POST', `/connectors/${id}/revoke`)).status).toBe(200)
    expect(connectorHub.isOnline(id)).toBe(false)
    expect(await stateOf(id)).toBe('revoked')
  })

  it('tells apart an offline connector and an unreachable Redis', async () => {
    const { url } = await gateway()
    const { id, token } = await create()
    const offline = await call('GET', `/c/${id}/queues/emails/jobs`)
    expect(offline.status).toBe(503)
    expect(offline.json).toMatchObject({ code: 'connector_offline' })

    const { redis } = await online(url, id, token)
    // Being offline before leaves no waiting time behind.
    expect((await call('POST', `/connectors/${id}/check`)).json.ok).toBe(true)
    closeRedisConnection(id)
    await until(() => connectorHub.isOnline(id), 'back')
    redis.close()
    const down = await call('POST', `/connectors/${id}/check`)
    expect(down.json).toMatchObject({ ok: false, code: 'connector_redis_unreachable' })
  }, 20_000)

  it.each(['disable', 'delete', 'suspend'])('%s disconnects at once', async (how) => {
    const { url } = await gateway(async () => how === 'suspend')
    const { id, token } = await create()
    // A second connection, because the last or default one may be protected.
    await call('POST', '/connections', {
      name: 'Default',
      url: 'redis://localhost',
      isDefault: true,
    })
    const { redis, log } = await online(url, id, token)
    await getRedis(id, CONNECTOR_REDIS_URL)
    expect(redis.sockets.size).toBeGreaterThan(0)

    if (how === 'disable') {
      expect((await call('PATCH', `/connections/${id}`, { enabled: false })).status).toBe(200)
    } else if (how === 'delete') {
      expect((await call('DELETE', `/connections/${id}`)).status).toBe(200)
    } else {
      await allocateCapacity(
        AUTHLESS_ORG_ID,
        { ...PLANS.free.limits, 'connections.enabled': 0 },
        {
          reason: 'test',
        }
      )
    }
    expect(connectorHub.isOnline(id)).toBe(false)
    await until(() => redis.sockets.size === 0, 'Redis connections closed')
    await until(
      () => log.some((line) => /not valid|disabled|paused/.test(line)),
      'refused with a reason'
    )
    expect(connectorHub.isOnline(id)).toBe(false)
  })

  it('ends a command whose reply is too large instead of asking for it forever', async () => {
    const { url } = await gateway()
    const { id, token } = await create()
    let asked = 0
    await online(url, id, token, (args) => {
      if (args[0] !== 'get') return undefined
      asked += 1
      return '$999999999\r\n'
    })
    const redis = await getRedis(id, CONNECTOR_REDIS_URL)
    await expect(redis.get('huge')).rejects.toThrow('One reply can be up to 16 MB')
    await Bun.sleep(300)
    expect(asked).toBe(1)
    // The next request is not held responsible, after a short pause.
    expect(await (await getRedis(id, CONNECTOR_REDIS_URL)).ping()).toBe('PONG')
  })

  it('tells people why a page with too much data does not load', async () => {
    const { url } = await gateway()
    const { id, token } = await create()
    await online(url, id, token, ([command]) => {
      if (command?.toLowerCase() === 'exists') return ':1\r\n'
      return command?.toLowerCase() === 'hgetall' ? '$999999999\r\n' : undefined
    })
    const page = await call('GET', `/c/${id}/queues/emails/jobs/1`)
    expect(page.status).toBe(503)
    expect(page.json).toMatchObject({ code: 'connector_limit' })
    expect(page.json.message).toContain('too large for the private Redis connector')
  })

  it.each([
    ['the tunnel', 'tunnel'],
    ['only its Redis connection', 'redis'],
  ])('sends a command once when %s ends before the reply', async (_name, what) => {
    const { url } = await gateway()
    const { id, token } = await create()
    let asked = 0
    let endRedis = () => {}
    await online(url, id, token, (args, socket) => {
      if (args[0] !== 'incr') return undefined
      asked += 1
      endRedis = () => void socket.end()
      return null
    })
    const redis = await getRedis(id, CONNECTOR_REDIS_URL)
    const result = redis.incr('jobs').catch((error: Error) => error)
    await until(() => asked === 1, 'command arrived')
    if (what === 'redis') endRedis()
    else {
      for (const session of connectorHub.all()) {
        connectorHub.remove(session)
        session.close(1012)
      }
    }
    expect(await result).toBeInstanceOf(Error)
    await until(() => connectorHub.isOnline(id), 'back')
    expect(await (await getRedis(id, CONNECTOR_REDIS_URL)).ping()).toBe('PONG')
    await Bun.sleep(400)
    expect(asked).toBe(1)
  })

  it('is unreachable for the alert monitor while offline, never empty', async () => {
    const { id } = await create()
    await redisDiscoveredQueueRepository.upsertConfirmedQueues(id, ['emails'], new Date())
    const rule = await alertRuleRepository.create({
      organizationId: AUTHLESS_ORG_ID,
      connectionId: id,
      queueName: null,
      name: 'Backlog',
      type: 'failure_threshold',
      config: { count: 1, windowMinutes: 5 },
      enabled: true,
      notificationChannels: [],
      cooldownMinutes: 1,
    } as never)
    await expect(getQueue(id, CONNECTOR_REDIS_URL, 'emails')).rejects.toBeInstanceOf(
      RedisUnavailableError
    )
    const poll = () =>
      __alertMonitorTestUtils.processConnection(id, [rule], { collectRedisHealth: true })
    await expect(poll()).resolves.toBeUndefined()
    const db = await getDb()
    expect(await db.select().from(alertCheckCursor)).toEqual([])
    expect(await db.select().from(alertEvent)).toEqual([])
  })
})
