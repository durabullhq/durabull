import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activityRepository,
  closeDb,
  connectionOutageRepository,
  encryptRedisUrl,
  eq,
  getDb,
  member,
  organization,
  type RedisConnection,
  redisConnection,
  redisConnectionRepository,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { createApiApp } from '../app'
import { setDemoDirectory } from '../demo/registry'
import { listConnectionsHandler } from '../mcp/tools/list-connections-handler'
import { __alertMonitorTestUtils } from './alert-monitor'
import { resetAuthlessStateForTests } from './authless'
import { setBackgroundOwner } from './background-tasks'
import { describeOutage } from './connection-outage-state'
import {
  __connectionOutageTestUtils,
  escalateOutages,
  noteReached,
  noteUnreachable,
  recordObservations,
} from './connection-outages'
import * as redisModule from './redis'
import { requireUsableConnection } from './slack/operations'

const mutableEnv = env as { -readonly [K in keyof typeof env]?: (typeof env)[K] }
const originalEnv = { ...env }
const originalDir = process.env.DURABULL_PGLITE_DIR
const HOUR = 3_600_000
const DAY = 24 * HOUR
const START = Date.parse('2026-12-01T08:00:00Z')
const ORG = 'outage-org'
const idOf = (index: number) => `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`
const at = (ms: number) => new Date(START + ms)
const refused = (id: string) => new redisModule.RedisUnavailableError(id, 'connect ECONNREFUSED')

type Message = Parameters<
  NonNullable<NonNullable<Parameters<typeof escalateOutages>[0]>['send']>
>[0]
type Outcome = 'sent' | 'rate_limited' | 'quota_exceeded' | 'failed'
let directory = ''
let outbox: Message[] = []
let outcome: Outcome = 'sent'
const send = async (message: Message): Promise<Outcome> => {
  outbox.push(message)
  return outcome
}
const escalate = (ms: number) => escalateOutages({ now: at(ms), pauseMs: 0, send })

async function find(index: number): Promise<RedisConnection> {
  const db = await getDb()
  const [row] = await db
    .select()
    .from(redisConnection)
    .where(eq(redisConnection.id, idOf(index)))
  return row
}

/** One poll in which these connections were down, and the rest of `all` answered. */
async function poll(ms: number, down: number[], up: number[] = [99]) {
  for (const index of down) noteUnreachable(idOf(index), refused(idOf(index)))
  for (const index of up) noteReached(idOf(index))
  return recordObservations(at(ms))
}

/** Down in every hour from `from` to `to`. */
async function stayDown(from: number, to: number, down: number[]) {
  for (let ms = from; ms <= to; ms += HOUR) await poll(ms, down)
}

async function addConnection(index: number, organizationId = ORG) {
  const db = await getDb()
  await db.insert(redisConnection).values({
    id: idOf(index),
    name: `Redis ${index}`,
    url: encryptRedisUrl('redis://localhost:1/0'),
    organizationId,
  })
}

async function addPerson(id: string, role: string, organizationId = ORG, emailVerified = true) {
  const db = await getDb()
  await db.insert(user).values({ id, name: id, email: `${id}@example.test`, emailVerified })
  await db.insert(member).values({ id: `m-${id}`, userId: id, organizationId, role })
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-outages-'))
  process.env.DURABULL_PGLITE_DIR = directory
  mutableEnv.DATABASE_URL = undefined
  await closeDb()
})

beforeEach(async () => {
  Object.assign(mutableEnv, {
    DURABULL_CLOUD: true,
    DURABULL_ENV_CONNECTIONS: false,
    DURABULL_AUTHLESS: false,
    DURABULL_CONNECTION_SUSPEND_AFTER_DAYS: undefined,
    RESEND_API_KEY: 'test',
    DURABULL_REDIS_URL_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    APP_BASE_URL: 'https://app.example.test',
  })
  __connectionOutageTestUtils.reset()
  setBackgroundOwner(null)
  outbox = []
  outcome = 'sent'
  const db = await getDb()
  await db.delete(organization)
  await db.delete(user)
  await db.insert(organization).values({ id: ORG, name: 'Acme', slug: 'acme' })
  await addPerson('owner', 'owner')
  await addPerson('admin', 'admin')
  await addPerson('member', 'member')
  await addPerson('unverified', 'admin', ORG, false)
  for (const index of [1, 2, 99]) await addConnection(index)
})

afterAll(async () => {
  Object.assign(mutableEnv, originalEnv)
  resetAuthlessStateForTests()
  await closeDb()
  if (originalDir) process.env.DURABULL_PGLITE_DIR = originalDir
  else delete process.env.DURABULL_PGLITE_DIR
  await rm(directory, { recursive: true, force: true })
})

describe('recording outages', () => {
  it('keeps the start of an outage and ends it with the first answer', async () => {
    await stayDown(0, 5 * HOUR, [1])
    expect((await find(1)).unreachableSince).toEqual(at(0))
    expect((await find(99)).unreachableSince).toBeNull()

    await poll(6 * HOUR, [], [1])
    expect(await find(1)).toMatchObject({ unreachableSince: null, unreachableCheckedAt: null })
  })

  it('counts a connection that answered once in a cycle as reached', async () => {
    noteReached(idOf(1))
    noteUnreachable(idOf(1), refused(idOf(1)))
    noteUnreachable(idOf(2), refused(idOf(2)))
    noteReached(idOf(2))
    await recordObservations(at(0))
    expect((await find(1)).unreachableSince).toBeNull()
    expect((await find(2)).unreachableSince).toBeNull()
  })

  it('ignores errors that say nothing about the network', async () => {
    noteUnreachable(idOf(1), new Error('NOPERM'))
    noteUnreachable(
      idOf(1),
      new redisModule.RedisUnavailableError(idOf(1), 'ERR max number of clients reached')
    )
    noteReached(idOf(99))
    await recordObservations(at(0))
    expect((await find(1)).unreachableSince).toBeNull()
  })

  it('starts over when nobody looked for a day', async () => {
    await stayDown(0, 30 * HOUR, [1])
    await escalate(30 * HOUR)
    expect((await find(1)).unreachableWarnedAt).not.toBeNull()

    await poll(60 * HOUR, [1])
    expect(await find(1)).toMatchObject({
      unreachableSince: at(60 * HOUR),
      unreachableWarnedAt: null,
    })
  })

  it('does not start over because the last failure was not written down', async () => {
    await stayDown(0, DAY, [1])
    await escalate(DAY)
    // Within the hour after the last write, so only seen.
    await poll(DAY + 59 * 60_000, [1])
    await poll(2 * DAY + 30 * 60_000, [1])
    expect(await find(1)).toMatchObject({ unreachableSince: at(0), unreachableWarnedAt: at(DAY) })
  })

  it('does not blame the connections when this server reaches none of many', async () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    for (const index of [3, 4, 5]) await addConnection(index)
    expect(await poll(0, [1, 2, 3, 4, 5], [])).toBe(false)
    expect((await find(1)).unreachableSince).toBeNull()
    // A few dead ones alone are still dead.
    expect(await poll(HOUR, [1, 2], [])).toBe(true)
    expect((await find(1)).unreachableSince).toEqual(at(HOUR))
    warning.mockRestore()
  })

  it('does not take the store of a demo account for proof that the network works', async () => {
    const warning = spyOn(console, 'warn').mockImplementation(() => {})
    setDemoDirectory({
      hostname: 'demo.example.test',
      redisOptions: () => null,
      connectionIds: () => [idOf(99)],
      queueNames: [],
      mayAddIncident: () => true,
      countIncident: () => {},
    })
    try {
      for (const index of [3, 4, 5]) await addConnection(index)
      expect(await poll(0, [1, 2, 3, 4, 5], [99])).toBe(false)
      expect((await find(1)).unreachableSince).toBeNull()
      // And a store that is gone is no outage of a customer.
      expect(await poll(HOUR, [99], [])).toBe(false)
      expect((await find(99)).unreachableSince).toBeNull()
    } finally {
      setDemoDirectory(null)
      warning.mockRestore()
    }
  })

  it('is off outside the cloud unless it is configured', async () => {
    mutableEnv.DURABULL_CLOUD = false
    expect(await poll(0, [1])).toBe(false)
    mutableEnv.DURABULL_CONNECTION_SUSPEND_AFTER_DAYS = 3
    expect(await poll(0, [1])).toBe(true)
    mutableEnv.DURABULL_ENV_CONNECTIONS = true
    expect(await poll(HOUR, [1])).toBe(false)
  })
})

describe('warning and suspension', () => {
  it('emails owners and admins once after a day, and suspends seven days later', async () => {
    await stayDown(0, 23 * HOUR, [1, 2])
    await escalate(23 * HOUR)
    expect(outbox).toHaveLength(0)
    expect(describeOutage(await find(1))).toBeNull()

    await poll(24 * HOUR, [1, 2])
    await escalate(24 * HOUR)
    await escalate(24 * HOUR + 60_000)
    expect(outbox).toHaveLength(1)
    expect(outbox[0].to.sort()).toEqual(['admin@example.test', 'owner@example.test'])
    expect(outbox[0].connections.map(({ name }) => name)).toEqual(['Redis 1', 'Redis 2'])
    expect(outbox[0].suspendsAt).toEqual(at(8 * DAY))
    expect(outbox[0].settingsUrl).toBe('https://app.example.test/acme/settings/connections')
    expect(describeOutage(await find(1))).toEqual({
      since: at(0).toISOString(),
      suspendsAt: at(8 * DAY).toISOString(),
      suspendedAt: null,
    })

    // The second one comes back in time.
    await stayDown(25 * HOUR, 8 * DAY - HOUR, [1])
    await poll(8 * DAY - HOUR, [], [2])
    await escalate(8 * DAY - HOUR)
    expect((await find(1)).unreachableSuspendedAt).toBeNull()

    await poll(8 * DAY, [1])
    await escalate(8 * DAY)
    expect((await find(1)).unreachableSuspendedAt).toEqual(at(8 * DAY))
    expect((await find(2)).unreachableSuspendedAt).toBeNull()
    expect(outbox).toHaveLength(1)
    await Bun.sleep(100)
    const activity = await activityRepository.list(ORG, { since: new Date(0) }, 10)
    expect(activity).toHaveLength(1)
    expect(activity[0]).toMatchObject({
      action: 'connection.suspended',
      source: 'system',
      connectionName: 'Redis 1',
    })
  }, 30_000)

  it('does not suspend what nobody has tried recently', async () => {
    await stayDown(0, DAY, [1])
    await escalate(DAY)
    await escalate(9 * DAY)
    expect((await find(1)).unreachableSuspendedAt).toBeNull()
  })

  it.each([
    'before',
    'after',
  ] as const)('does not suspend what answers just %s the suspension is written', async (moment) => {
    await stayDown(0, DAY, [1, 2])
    await escalate(DAY)
    await poll(8 * DAY - HOUR, [1, 2])
    await poll(8 * DAY, [1, 2])
    const db = await getDb()
    // The gap in between restarted the clock.
    await db
      .update(redisConnection)
      .set({ unreachableSince: at(0), unreachableWarnedAt: at(DAY) })
      .where(eq(redisConnection.name, 'Redis 1'))
    const suspendDue = connectionOutageRepository.suspendDue
    const write = spyOn(connectionOutageRepository, 'suspendDue').mockImplementation(
      async (...args) => {
        if (moment === 'before') noteReached(idOf(1))
        const result = await suspendDue(...args)
        if (moment === 'after') noteReached(idOf(1))
        return result
      }
    )
    try {
      await escalate(8 * DAY)
    } finally {
      write.mockRestore()
    }
    expect(await find(1)).toMatchObject({ unreachableSince: null, unreachableSuspendedAt: null })
    await Bun.sleep(50)
    expect(await activityRepository.list(ORG, { since: new Date(0) }, 10)).toHaveLength(0)
  })

  it('starts the seven days only once the email was accepted', async () => {
    await stayDown(0, DAY, [1])
    outcome = 'rate_limited'
    await escalate(DAY)
    expect((await find(1)).unreachableWarnedAt).toBeNull()
    await escalate(DAY + 60_000)
    expect(outbox).toHaveLength(1)

    outcome = 'sent'
    await escalate(DAY + 11 * 60_000)
    expect(outbox).toHaveLength(2)
    expect((await find(1)).unreachableWarnedAt).toEqual(at(DAY + 11 * 60_000))
  })

  it('stops retrying an address that keeps failing', async () => {
    outcome = 'failed'
    await stayDown(0, 2 * DAY, [1])
    await escalate(2 * DAY)
    expect((await find(1)).unreachableWarnedAt).toBeNull()
    await stayDown(2 * DAY + HOUR, 3 * DAY, [1])
    await escalate(3 * DAY)
    expect((await find(1)).unreachableWarnedAt).toEqual(at(3 * DAY))
  })

  it('emails the other organizations when one cannot be reached', async () => {
    const db = await getDb()
    await db.insert(organization).values({ id: 'z-org', name: 'Zeta', slug: 'zeta' })
    await addPerson('zoe', 'owner', 'z-org')
    await addConnection(3, 'z-org')
    await stayDown(0, DAY, [1, 3])
    const failing = async (message: Message): Promise<Outcome> => {
      outbox.push(message)
      return message.organizationName === 'Acme' ? 'failed' : 'sent'
    }
    const run = (ms: number) => escalateOutages({ now: at(ms), pauseMs: 0, send: failing })
    await run(DAY)
    expect(outbox.map(({ organizationName }) => organizationName)).toEqual(['Acme', 'Zeta'])
    expect((await find(1)).unreachableWarnedAt).toBeNull()
    expect((await find(3)).unreachableWarnedAt).toEqual(at(DAY))

    // The one that failed waits for an hour.
    await run(DAY + 59 * 60_000)
    expect(outbox).toHaveLength(2)
    await run(DAY + HOUR)
    expect(outbox).toHaveLength(3)
  })

  it('stops for every organization when the provider has no quota left', async () => {
    const db = await getDb()
    await db.insert(organization).values({ id: 'z-org', name: 'Zeta', slug: 'zeta' })
    await addPerson('zoe', 'owner', 'z-org')
    await addConnection(3, 'z-org')
    await stayDown(0, DAY, [1, 3])
    outcome = 'quota_exceeded'
    await escalate(DAY)
    await escalate(DAY + 59 * 60_000)
    expect(outbox).toHaveLength(1)
  })

  it('does not count an email about an earlier outage for a new one', async () => {
    await stayDown(0, DAY, [1])
    await escalateOutages({
      now: at(DAY),
      pauseMs: 0,
      send: async () => {
        await poll(DAY + 1_000, [], [1])
        await poll(DAY + 5_000, [1])
        return 'sent'
      },
    })
    expect(await find(1)).toMatchObject({
      unreachableSince: at(DAY + 5_000),
      unreachableWarnedAt: null,
    })
  })

  it('shows the date in the app when there is no email provider', async () => {
    mutableEnv.RESEND_API_KEY = undefined
    await stayDown(0, DAY, [1])
    await escalate(DAY)
    expect(outbox).toHaveLength(0)
    expect(describeOutage(await find(1))?.suspendsAt).toBe(at(8 * DAY).toISOString())
  })

  it('sends nothing once another process took over while it looked up the people', async () => {
    await stayDown(0, DAY, [1])
    let current = true
    setBackgroundOwner({ isCurrent: () => current, fence: () => ({ epoch: 1 }) })
    const lookup = spyOn(connectionOutageRepository, 'listRecipients').mockImplementation(
      async () => {
        current = false
        return ['owner@example.test']
      }
    )
    try {
      await escalate(DAY)
    } finally {
      lookup.mockRestore()
    }
    expect(outbox).toHaveLength(0)
  })

  it('does nothing in a process that lost the background lease', async () => {
    await stayDown(0, DAY, [1])
    setBackgroundOwner({ isCurrent: () => true, fence: () => ({ epoch: 12345 }) })
    await escalate(DAY)
    expect((await find(1)).unreachableWarnedAt).toBeNull()
  })
})

describe('a suspended connection', () => {
  async function suspend(index: number) {
    const db = await getDb()
    await db
      .update(redisConnection)
      .set({
        unreachableSince: at(0),
        unreachableCheckedAt: at(8 * DAY),
        unreachableWarnedAt: at(DAY),
        unreachableSuspendedAt: at(8 * DAY),
      })
      .where(eq(redisConnection.id, idOf(index)))
  }

  it('is not dialed by any background work', async () => {
    await suspend(1)
    const db = await getDb()
    await db.delete(redisConnection).where(eq(redisConnection.id, idOf(99)))
    const dialed: string[] = []
    const getRedis = spyOn(redisModule, 'getRedis').mockImplementation(async (id) => {
      dialed.push(id)
      throw refused(id)
    })
    const getQueue = spyOn(redisModule, 'getQueue').mockImplementation(async (id) => {
      dialed.push(id)
      throw refused(id)
    })
    try {
      await __alertMonitorTestUtils.runPollCycle()
      await __alertMonitorTestUtils.runJobAutoResolveCycle()
      await __alertMonitorTestUtils.processConnection(idOf(1), [], { collectRedisHealth: true })
    } finally {
      getRedis.mockRestore()
      getQueue.mockRestore()
    }
    expect(new Set(dialed)).toEqual(new Set([idOf(2)]))
    expect((await find(2)).unreachableSince).not.toBeNull()
    expect(await connectionOutageRepository.findSuspendedIds()).toEqual([idOf(1)])
  })

  it('is refused by MCP and Slack', async () => {
    await suspend(1)
    const { connections } = await listConnectionsHandler({
      principal: { type: 'service_account', organizationId: ORG },
      pageSize: 50,
    } as never)
    expect(connections.map(({ id }) => id).sort()).toEqual([idOf(2), idOf(99)])
    await expect(requireUsableConnection(ORG, idOf(1))).rejects.toThrow('is suspended')
  })
})

describe('reconnecting', () => {
  const json = { 'content-type': 'application/json' }

  async function appWithSuspended(url: string) {
    Object.assign(mutableEnv, { DURABULL_AUTHLESS: true, DURABULL_CLOUD: false })
    resetAuthlessStateForTests()
    const { app } = await createApiApp({ enableLogging: false })
    const created = await app.request('/api/connections', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ name: 'Gone', url }),
    })
    const { id } = ((await created.json()) as { connection: { id: string } }).connection
    const db = await getDb()
    await db
      .update(redisConnection)
      .set({
        unreachableSince: at(0),
        unreachableWarnedAt: at(DAY),
        unreachableSuspendedAt: at(DAY),
      })
      .where(eq(redisConnection.id, id))
    return { app, id }
  }

  it('stays suspended while Redis does not answer, and says so everywhere', async () => {
    const { app, id } = await appWithSuspended('redis://127.0.0.1:1/0')
    const list = (await (await app.request('/api/connections')).json()) as {
      connections: Array<{ id: string; suspended: boolean; unreachable: unknown }>
    }
    expect(list.connections.find((connection) => connection.id === id)).toMatchObject({
      suspended: false,
      unreachable: {
        since: at(0).toISOString(),
        suspendsAt: null,
        suspendedAt: at(DAY).toISOString(),
      },
    })
    const queues = await app.request(`/api/c/${id}/queues`)
    expect(queues.status).toBe(409)
    expect(await queues.json()).toMatchObject({ code: 'connection_unreachable' })
    expect((await app.request(`/api/c/${id}/alerts/rules`)).status).toBe(200)

    const answer = await app.request(`/api/connections/${id}/reconnect`, { method: 'POST' })
    expect(answer.status).toBe(400)
    expect(await answer.json()).toMatchObject({ success: false })
    expect(await connectionOutageRepository.findSuspendedIds()).toEqual([id])
  })

  it('resumes once Redis answers, even if it does not answer anything after that', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data(socket, data) {
          // INFO of the ready check, CLIENT SETINFO and PING.
          for (const command of data.toString().split(/(?=\*\d+\r\n)/)) {
            if (/\r\nquit\r\n/i.test(command)) continue
            const info = 'redis_version:7.0.0\r\nloading:0\r\n'
            if (/\r\ninfo\r\n/i.test(command)) socket.write(`$${info.length}\r\n${info}\r\n`)
            else socket.write(/\r\nping\r\n/i.test(command) ? '+PONG\r\n' : '+OK\r\n')
          }
        },
      },
    })
    try {
      const { app, id } = await appWithSuspended(`redis://127.0.0.1:${server.port}/0`)
      const answer = await app.request(`/api/connections/${id}/reconnect`, { method: 'POST' })
      expect(await answer.json()).toMatchObject({ success: true })
      expect(answer.status).toBe(200)
      expect(await connectionOutageRepository.findSuspendedIds()).toEqual([])
    } finally {
      server.stop(true)
    }
  })

  it('does not open a socket file where the store of the demo has one', async () => {
    let opened = 0
    const path = join(directory, 'kv.sock')
    const server = Bun.listen({
      unix: path,
      socket: {
        open: () => {
          opened += 1
        },
        data: () => {},
      },
    })
    try {
      const { app, id } = await appWithSuspended('redis://127.0.0.1:1/0')
      // Such an address could be saved before it was refused.
      await (await getDb())
        .update(redisConnection)
        .set({ url: encryptRedisUrl(`redis://localhost/0?path=${path}`) })
        .where(eq(redisConnection.id, id))
      mutableEnv.DURABULL_DEMO_HOST = 'demo.example.test'
      const answer = await app.request(`/api/connections/${id}/reconnect`, { method: 'POST' })
      expect(answer.status).toBe(400)
      expect(opened).toBe(0)
      expect(await connectionOutageRepository.findSuspendedIds()).toEqual([id])
    } finally {
      mutableEnv.DURABULL_DEMO_HOST = undefined
      server.stop(true)
    }
  })

  it('says so when the connection was deleted meanwhile', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        async data(socket, data) {
          for (const command of data.toString().split(/(?=\*\d+\r\n)/)) {
            const info = 'redis_version:7.0.0\r\nloading:0\r\n'
            if (/\r\ninfo\r\n/i.test(command)) socket.write(`$${info.length}\r\n${info}\r\n`)
            else if (/\r\nping\r\n/i.test(command)) {
              await (await getDb()).delete(redisConnection).where(eq(redisConnection.name, 'Gone'))
              socket.write('+PONG\r\n')
            } else socket.write('+OK\r\n')
          }
        },
      },
    })
    try {
      const { app, id } = await appWithSuspended(`redis://127.0.0.1:${server.port}/0`)
      const answer = await app.request(`/api/connections/${id}/reconnect`, { method: 'POST' })
      expect(answer.status).toBe(404)
    } finally {
      server.stop(true)
    }
  })

  it('is lifted by another address or by turning the connection off and on, not by a rename', async () => {
    const { app, id } = await appWithSuspended('redis://127.0.0.1:1/0')
    const patch = (body: object) =>
      app.request(`/api/connections/${id}`, {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify(body),
      })
    await patch({ name: 'Renamed', url: 'redis://127.0.0.1:1/0', enabled: true })
    expect(await connectionOutageRepository.findSuspendedIds()).toEqual([id])
    await patch({ url: 'redis://127.0.0.1:2/0' })
    expect(await connectionOutageRepository.findSuspendedIds()).toEqual([])
    expect(await redisConnectionRepository.findByIdUnsafe(id)).toMatchObject({
      unreachableSince: null,
    })
  })
})
