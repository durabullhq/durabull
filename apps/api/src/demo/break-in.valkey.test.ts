import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { getDb, member, organization, redisConnectionRepository, sql } from '@durabull/dal'
import { demoRedisUrl } from '@durabull/utils/demo-account'
import { Redis, type RedisOptions } from 'ioredis'
import { demoRedisOptions } from './registry'
import { APP, DEMO, hasKvStore, send, startTestServer, type TestServer, visit } from './test-server'

setDefaultTimeout(30_000)

const PASSWORD = 'correct horse battery staple'
type Visitor = Awaited<ReturnType<typeof visit>>

const leaseIdOf = (visitor: Visitor) => visitor.organization.id.replace('durabull-demo-org-', '')
const mcpCall = (tool: string, args = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: tool, arguments: args },
})

describe.skipIf(!hasKvStore)('breaking out of a demo account', () => {
  let server: TestServer
  let ann: Visitor
  let ben: Visitor
  let customer: { cookie: string; connectionId: string }

  beforeAll(async () => {
    server = await startTestServer()
    ;[ann, ben] = [await visit(server), await visit(server)]

    // A real customer with a real sign-in, on the dashboard's own hostname.
    const signUp = await send(server, `${APP}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { Origin: APP },
      body: { name: 'Cleo', email: 'cleo@example.test', password: PASSWORD },
    })
    expect(signUp.status).toBe(200)
    const db = await getDb()
    await db
      .insert(organization)
      .values({ id: 'customer-org', name: 'Cleo Ltd', slug: 'cleo', createdAt: new Date() })
    await db.insert(member).values({
      id: 'customer-member',
      organizationId: 'customer-org',
      userId: signUp.body.user.id,
      role: 'owner',
      createdAt: new Date(),
    })
    const connection = await redisConnectionRepository.create({
      organizationId: 'customer-org',
      name: 'Customer Redis',
      url: 'redis://127.0.0.1:1',
    })
    const signIn = await send(server, `${APP}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { Origin: APP },
      body: { email: 'cleo@example.test', password: PASSWORD },
    })
    const cookies = signIn.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
    const active = await send(server, `${APP}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: { Origin: APP, Cookie: cookies.join('; ') },
      body: { organizationId: 'customer-org' },
    })
    expect(active.status).toBe(200)
    customer = {
      cookie: [
        ...cookies.filter((cookie) => cookie.includes('session_token')),
        ...active.headers.getSetCookie().map((cookie) => cookie.split(';')[0]),
      ].join('; '),
      connectionId: connection.id,
    }
  })

  afterAll(() => server?.stop())

  it('gives every visitor an account of their own', () => {
    expect(ann.started.status).toBe(303)
    expect(ann.started.headers.get('location')).toBe(`${DEMO}/${ann.organization.slug}`)
    expect(ann.connectionId).toBeTruthy()
    for (const key of ['cookie', 'connectionId', 'userId'] as const) {
      expect(ann[key]).not.toBe(ben[key])
    }
  })

  it('shows nothing of another connection, and not even whether it exists', async () => {
    const answers = []
    for (const id of [ben.connectionId, customer.connectionId, crypto.randomUUID(), 'x']) {
      for (const [method, path] of [
        ['GET', 'queues'],
        ['GET', 'queues/payment-processing/jobs'],
        ['GET', 'redis-keys/search?pattern=*'],
        ['GET', 'alerts/rules'],
        ['GET', 'metrics'],
        ['POST', 'queues/payment-processing/pause'],
        ['DELETE', 'queues/payment-processing'],
      ]) {
        answers.push(await ann.call(method, `/api/c/${id}/${path}`))
      }
      // The id of the own connection does not help in any other place either.
      answers.push(
        await ann.call('GET', `/api/c/${ann.connectionId}%2F..%2F${id}/queues`),
        await ann.call('GET', `/api/c/${id}/queues?connectionId=${ann.connectionId}`)
      )
    }
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([404]))
    expect(new Set(answers.map(({ body }) => JSON.stringify(body))).size).toBe(1)
  })

  it('lists and changes only what belongs to the visitor', async () => {
    const connections = await ann.call('GET', '/api/connections')
    expect(connections.body.connections).toHaveLength(1)
    expect((await ann.call('GET', `/api/connections/${customer.connectionId}`)).status).toBe(404)

    const bensEvent = (await ben.call('GET', '/api/alerts/events')).body.events[0]
    const bensRule = (await ben.call('GET', `/api/c/${ben.connectionId}/alerts/rules`)).body
      .rules[0]
    const mine = `/api/c/${ann.connectionId}/alerts`
    for (const attempt of [
      await ann.call('POST', `/api/alerts/events/${bensEvent.id}/resolve`),
      await ann.call('POST', `${mine}/events/${bensEvent.id}/acknowledge`),
      await ann.call('PATCH', `${mine}/rules/${bensRule.id}`, { enabled: false }),
      await ann.call('DELETE', `${mine}/rules/${bensRule.id}`),
      await ann.call('POST', `${mine}/rules/${bensRule.id}/test`, {}),
    ]) {
      expect(attempt.status).toBe(404)
    }
    const after = (await ben.call('GET', '/api/alerts/events')).body.events[0]
    expect(after).toEqual(bensEvent)
  })

  it('has no use for the session of a customer on the demo hostname', async () => {
    const works = await send(server, `${APP}/api/connections`, {
      headers: { Cookie: customer.cookie },
    })
    expect(works.body.connections).toHaveLength(1)

    const answer = await send(server, `${DEMO}/api/connections`, {
      headers: { Cookie: customer.cookie },
    })
    expect(answer).toMatchObject({ status: 401, body: { code: 'demo_ended' } })
    const session = await send(server, `${DEMO}/api/auth/get-session`, {
      headers: { Cookie: customer.cookie },
    })
    expect(session.body).toBeNull()
    // With both, it is the demo that counts.
    const both = await send(server, `${DEMO}/api/connections`, {
      headers: { Cookie: `${customer.cookie}; ${ann.cookie}` },
    })
    expect(both.body.connections.map(({ id }: { id: string }) => id)).toEqual([ann.connectionId])
  })

  it('has no use for the cookie of a demo on the hostname of customers', async () => {
    for (const path of ['/api/connections', `/api/c/${ann.connectionId}/queues`]) {
      const answer = await send(server, `${APP}${path}`, { headers: { Cookie: ann.cookie } })
      expect([401, 403]).toContain(answer.status)
      expect(JSON.stringify(answer.body)).not.toContain(ann.connectionId)
    }
    const session = await send(server, `${APP}/api/session`, { headers: { Cookie: ann.cookie } })
    expect(session.body.user).toBeNull()
    expect(
      (await send(server, `${APP}/api/demo/status`, { headers: { Cookie: ann.cookie } })).status
    ).toBe(404)
  })

  it('lets a customer reach a demo connection as little as any other', async () => {
    const answer = await send(server, `${APP}/api/c/${ann.connectionId}/queues`, {
      headers: { Cookie: customer.cookie },
    })
    expect(answer.status).toBe(403)
  })

  it('offers no way to sign in, up or change an account on the demo hostname', async () => {
    for (const path of [
      'sign-up/email',
      'sign-in/email',
      'sign-in/social',
      'request-password-reset',
      'change-email',
      'update-user',
      'delete-user',
      'organization/create',
      'organization/update',
      'organization/delete',
      'organization/invite-member',
      'organization/update-member-role',
      'mcp/register',
      'mcp/token',
      'toString',
    ]) {
      for (const method of ['GET', 'POST']) {
        const answer = await ann.call(
          method,
          `/api/auth/${path}`,
          method === 'GET' ? undefined : {}
        )
        expect({ path, status: answer.status }).toEqual({ path, status: 403 })
      }
    }
  })

  it('keeps everything closed that could leave the account', async () => {
    const attempts: [string, string, unknown?][] = [
      ['POST', '/api/connections', { name: 'mine', url: 'redis://127.0.0.1:6379' }],
      ['POST', '/api/connections/test', { url: 'redis://127.0.0.1:6379' }],
      ['PATCH', `/api/connections/${ann.connectionId}`, { url: 'redis://127.0.0.1:6379' }],
      ['DELETE', `/api/connections/${ann.connectionId}`],
      ['GET', '/api/connectors'],
      ['POST', '/api/service-accounts', { name: 'x', scopes: [] }],
      ['GET', '/api/service-accounts'],
      ['GET', '/api/billing'],
      ['POST', '/api/billing/checkout', {}],
      ['POST', '/api/billing/webhook', {}],
      ['POST', '/api/alerts/destinations', { type: 'webhook', url: 'https://example.com' }],
      ['POST', '/api/alerts/webhook-destinations', { url: 'https://example.com' }],
      ['GET', '/api/alerts/integrations/linear/connect'],
      ['GET', '/api/integrations/slack/install'],
      ['POST', '/api/slack/events', {}],
      ['POST', '/api/telemetry/collect', {}],
      ['PUT', '/api/user-settings/weekly-email', { subscribed: true }],
      ['GET', '/api/email/unsubscribe'],
      ['GET', '/api/invitations/x'],
      ['GET', `/api/c/${ann.connectionId}/queues/debug/keys/extra`],
      ['OPTIONS', '/api/connections'],
      ['GET', '/api//connections'],
      ['GET', '/api/connections/'],
      ['GET', '/api/new-route-nobody-thought-about'],
      ['POST', '/ingest/capture', {}],
      ['GET', '/ingest/static/array.js'],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['POST', '/anything', {}],
    ]
    for (const [method, path, body] of attempts) {
      const answer = await ann.call(method, path, body)
      expect({ path, code: answer.body.code }).toEqual({ path, code: 'demo_restricted' })
    }
  })

  it('takes no change from another site', async () => {
    const pause = `/api/c/${ann.connectionId}/queues/email-delivery/pause`
    for (const origin of ['https://evil.example', APP, 'null', '']) {
      const answer = await ann.call('POST', pause, undefined, { Origin: origin })
      expect(answer.status).toBe(403)
    }
    for (const [path, origin] of [
      ['/api/demo/start', 'https://evil.example'],
      ['/api/demo/restart', APP],
      ['/api/demo/agent', APP],
      ['/api/demo/seen', APP],
    ]) {
      expect((await ann.call('POST', path, undefined, { Origin: origin })).status).toBe(403)
    }
  })

  it('limits the size of a request, also one that hides its size', async () => {
    const path = `/api/c/${ann.connectionId}/queues/order-processing/jobs`
    const large = await ann.call('POST', path, { name: 'x', data: { text: 'x'.repeat(9_000) } })
    expect(large).toMatchObject({ status: 413, body: { code: 'demo_too_large' } })

    const chunk = new TextEncoder().encode('x'.repeat(4_096))
    let sent = 0
    const endless = new ReadableStream({
      pull(controller) {
        sent += 1
        if (sent > 1_000) controller.close()
        else controller.enqueue(chunk)
      },
    })
    const response = await server.app.request(`${DEMO}${path}`, {
      method: 'POST',
      headers: { Cookie: ann.cookie, Origin: DEMO, 'Content-Type': 'application/json' },
      body: endless,
    })
    expect(response.status).toBe(413)
    expect(sent).toBeLessThan(10)
  })

  it('ties the token of an agent to the demo and its hostname', async () => {
    const agent = (await ann.call('POST', '/api/demo/agent')).body
    expect(agent.url).toBe(`${DEMO}/mcp`)
    // Asking again gives the same one, so nobody collects them.
    expect((await ann.call('POST', '/api/demo/agent')).body).toEqual(agent)

    const ask = (host: string, body: unknown, token = agent.token) =>
      send(server, `${host}/mcp`, {
        method: 'POST',
        headers: {
          Host: new URL(host).host,
          Authorization: `Bearer ${token}`,
          Accept: 'application/json, text/event-stream',
        },
        body,
      })
    const own = await ask(DEMO, mcpCall('list_connections'))
    expect(own.status).toBe(200)
    expect(own.body).toContain(ann.connectionId)
    expect(own.body).not.toContain(ben.connectionId)
    expect(own.body).not.toContain(customer.connectionId)

    for (const connectionId of [ben.connectionId, customer.connectionId]) {
      const foreign = await ask(DEMO, mcpCall('list_queues', { connectionId }))
      expect(JSON.stringify(foreign.body)).not.toContain('payment-processing')
      expect(JSON.stringify(foreign.body)).toMatch(/error|Forbidden/i)
    }
    // After it was used, so that the answer does not come from a token the server remembers.
    expect((await ask(APP, mcpCall('list_connections'))).status).toBe(401)
    expect((await ask(DEMO, mcpCall('list_connections'), 'dbsa_wrong')).status).toBe(401)
  })

  it('refuses the address of a demo store to customers', async () => {
    const url = demoRedisUrl(leaseIdOf(ann))
    for (const [path, body] of [
      ['/api/connections', { name: 'x', url }],
      ['/api/connections/test', { url }],
      ['/api/connections', { name: 'x', url: 'redis://localhost/0?path=/tmp/kv.sock' }],
      ['/api/connections/test', { url: 'redis://localhost/0?path=/tmp/kv.sock' }],
    ] as const) {
      const answer = await send(server, `${APP}${path}`, {
        method: 'POST',
        headers: { Cookie: customer.cookie, Origin: APP },
        body,
      })
      expect(answer.status).toBeGreaterThanOrEqual(400)
      expect(answer.status).toBeLessThan(500)
    }
  })

  it('shows no address or password of the store', async () => {
    const { password, path } = demoRedisOptions(demoRedisUrl(leaseIdOf(ann)))
    expect(password).toBeTruthy()
    const base = `/api/c/${ann.connectionId}`
    for (const url of [
      '/api/connections',
      `/api/connections/${ann.connectionId}`,
      `${base}/workers`,
      `${base}/metrics/redis-health`,
      `${base}/queues`,
      `${base}/redis-keys/search?pattern=*`,
      '/api/app/config',
    ]) {
      const text = JSON.stringify((await ann.call('GET', url)).body)
      expect(text).not.toContain(String(password))
      expect(text).not.toContain(String(path))
      expect(text).not.toContain('durabull-demo.invalid')
    }
  })

  describe('with the password of an account, which nobody gets', () => {
    let options: RedisOptions
    let redis: Redis
    let bensKey: string

    beforeAll(async () => {
      options = demoRedisOptions(demoRedisUrl(leaseIdOf(ann)))
      const bens = demoRedisOptions(demoRedisUrl(leaseIdOf(ben)))
      redis = new Redis(options)
      const other = new Redis(bens)
      const [, keys] = await other.scan(0, 'COUNT', 10)
      bensKey = keys[0] ?? ''
      expect(await other.exists(bensKey)).toBe(1)
      other.disconnect()
      await redis.select(bens.db ?? 0)
    })
    afterAll(() => redis?.disconnect())

    it('cannot read or change another account, also from a script', async () => {
      const script = `return redis.call('EXISTS', '${bensKey}')`
      for (const attempt of [
        () => redis.exists(bensKey),
        () => redis.del(bensKey),
        () => redis.type(bensKey),
        () => redis.hgetall(bensKey),
        () => redis.rename(bensKey, 'x'),
        () => redis.eval(script, 0),
        () => redis.eval(`return redis.call('EXISTS', KEYS[1])`, 1, bensKey),
        () => redis.eval(`return redis.call('FLUSHALL')`, 0),
      ]) {
        await expect(attempt()).rejects.toThrow(/NOPERM|ACL|permission/i)
      }
    })

    it('cannot run a command that reaches beyond its keys', async () => {
      for (const command of [
        'FLUSHALL',
        'FLUSHDB',
        'KEYS *',
        'CONFIG GET *',
        'CONFIG SET dir /tmp',
        'ACL LIST',
        'ACL SETUSER x on nopass +@all ~*',
        'SHUTDOWN NOSAVE',
        'DEBUG SLEEP 1',
        'MONITOR',
        'SAVE',
        'BGSAVE',
        'REPLICAOF 127.0.0.1 1',
        'MODULE LIST',
        'MODULE LOAD /tmp/x.so',
        'FUNCTION LIST',
        'SCRIPT FLUSH',
        'CLIENT KILL TYPE normal',
        'CLIENT PAUSE 1000',
        'SWAPDB 1 2',
        'MIGRATE 127.0.0.1 1 x 0 10',
        'RANDOMKEY',
        'SUBSCRIBE x',
        'PUBLISH x y',
        'SLOWLOG GET',
        'LATENCY LATEST',
      ]) {
        const [name, ...rest] = command.split(' ')
        await expect(redis.call(name, ...rest)).rejects.toThrow(
          /NOPERM|(DEBUG|MODULE) command not allowed/
        )
      }
    })

    it('has no way in without it', async () => {
      const attempt = new Redis({
        ...options,
        username: 'default',
        password: 'guess',
        lazyConnect: true,
        retryStrategy: () => null,
      })
      attempt.on('error', () => {})
      await expect(attempt.connect()).rejects.toThrow()
      attempt.disconnect()
    })
  })

  // Last, because it ends the visits.
  it('leaves nothing behind when the visit is over', async () => {
    const agent = (await ben.call('POST', '/api/demo/agent')).body
    const options = demoRedisOptions(demoRedisUrl(leaseIdOf(ben)))
    const connected = new Redis({ ...options, retryStrategy: () => null })
    connected.on('error', () => {})
    await connected.ping()

    expect((await ben.call('POST', '/api/auth/sign-out')).status).toBe(200)
    expect((await ben.call('GET', '/api/connections')).body.code).toBe('demo_ended')
    expect(() => demoRedisOptions(demoRedisUrl(leaseIdOf(ben)))).toThrow()
    await expect(connected.ping()).rejects.toThrow()
    connected.disconnect()
    const mcp = await send(server, `${DEMO}/mcp`, {
      method: 'POST',
      headers: { Host: 'demo.localhost', Authorization: `Bearer ${agent.token}` },
      body: mcpCall('list_connections'),
    })
    expect(mcp.status).toBe(401)

    // What was written in the background may come after the visit.
    await Bun.sleep(500)
    expect(await findTraces(leaseIdOf(ben))).toEqual([])
    expect(await findTraces(leaseIdOf(ann))).not.toEqual([])
    expect((await ann.call('GET', `/api/c/${ann.connectionId}/queues`)).status).toBe(200)
  })

  /** Every table with a row that names the visit, whatever the column. */
  async function findTraces(leaseId: string): Promise<string[]> {
    const db = await getDb()
    const tables = await db.execute<{ name: string }>(
      sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'`
    )
    const found: string[] = []
    for (const { name } of tables.rows) {
      const rows = await db.execute(
        sql`SELECT 1 FROM ${sql.identifier(name)} AS t WHERE t::text LIKE ${`%${leaseId}%`} LIMIT 1`
      )
      if (rows.rows.length > 0) found.push(name)
    }
    return found.sort()
  }
})
