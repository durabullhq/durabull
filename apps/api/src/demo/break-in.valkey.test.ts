import { dlopen, FFIType } from 'bun:ffi'
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { getDb, member, organization, redisConnectionRepository, sql } from '@durabull/dal'
import { MCP_TOOL_NAMES } from '@durabull/mcp'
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
  /** Has not used up any limit yet. */
  let cem: Visitor
  let customer: { cookie: string; connectionId: string }

  beforeAll(async () => {
    server = await startTestServer()
    ;[ann, ben, cem] = [await visit(server), await visit(server), await visit(server)]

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
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([401]))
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
      ['POST', `/api/connections/${ann.connectionId}/reconnect`],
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

  it('shows no address or password of the store to an agent, with any tool', async () => {
    const { token } = (await ann.call('POST', '/api/demo/agent')).body
    const { path, password } = demoRedisOptions(demoRedisUrl(leaseIdOf(ann)))
    const queues = `/api/c/${ann.connectionId}/queues`
    const { jobs } = (await ann.call('GET', `${queues}/payment-processing/jobs?status=failed`)).body
    const { rules } = (await ann.call('GET', `/api/c/${ann.connectionId}/alerts/rules`)).body
    const { events } = (await ann.call('GET', '/api/alerts/events')).body
    const { scheduledJobs } = (
      await ann.call('GET', `/api/c/${ann.connectionId}/scheduled-jobs/queue/order-processing`)
    ).body
    const common = {
      connectionId: ann.connectionId,
      queueName: 'payment-processing',
      jobId: jobs[0].id,
      ruleId: rules[0].id,
      eventId: events[0].id,
      minutes: 5,
      view: 'overview',
    }
    const answered = new Set<string>()
    const ask = (body: unknown) =>
      send(server, `${DEMO}/mcp`, {
        method: 'POST',
        headers: {
          Host: 'demo.localhost',
          Authorization: `Bearer ${token}`,
          Accept: 'application/json, text/event-stream',
        },
        body,
      })
    for (const tool of MCP_TOOL_NAMES) {
      const input = tool === 'get_scheduled_job' ? { ...common, ...scheduledJobs[0] } : common
      let answer = await ask(mcpCall(tool, input))
      // It has budgets of its own, which are not what this is about.
      if (answer.status === 429) {
        await Bun.sleep(Number(answer.headers.get('Retry-After')) * 1_000)
        answer = await ask(mcpCall(tool, input))
      }
      const { status, body } = answer
      const text = JSON.stringify(body)
      expect({ tool, status }).toEqual({ tool, status: 200 })
      if (!text.includes('isError')) answered.add(tool)
      for (const secret of [path, password, '.sock', 'durabull-demo.invalid']) {
        expect(text, tool).not.toContain(String(secret))
      }
    }
    expect([...answered]).toEqual(
      expect.arrayContaining([
        'get_connection_overview',
        'get_workers',
        'get_redis_health',
        'get_scheduled_job',
      ])
    )

    for (const body of [
      mcpCall('a_tool_nobody_thought_about'),
      [mcpCall('list_connections'), mcpCall('list_connections')],
    ]) {
      expect(await ask(body)).toMatchObject({ status: 403, body: { code: 'demo_restricted' } })
    }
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
      expect({ path, body, status: answer.status }).toEqual({ path, body, status: 400 })
    }
  })

  it('keeps the password of the store out of the database', async () => {
    const { path, password } = demoRedisOptions(demoRedisUrl(leaseIdOf(ann)))
    const row = await redisConnectionRepository.findByIdUnsafe(ann.connectionId)
    // What a stolen database would give away: an address that leads nowhere.
    expect(row?.url).toBe(demoRedisUrl(leaseIdOf(ann)))
    expect(new URL(row?.url ?? '')).toMatchObject({
      hostname: 'durabull-demo.invalid',
      username: '',
      password: '',
    })
    for (const secret of [path, password, ann.cookie.split('=')[1]]) {
      expect(await findTraces(String(secret))).toEqual([])
    }
  })

  it('gives the store none of the secrets of the server', async () => {
    if (process.platform !== 'linux') return
    const socket = String(demoRedisOptions(demoRedisUrl(leaseIdOf(ann))).path)
    const processes = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))
    const command = (id: string) => {
      try {
        return readFileSync(`/proc/${id}/cmdline`, 'utf8')
      } catch {
        return ''
      }
    }
    const stores = processes.filter((id) => /(valkey|redis)-server/.test(command(id)))
    expect(stores.length).toBeGreaterThan(0)
    for (const id of stores) expect(readFileSync(`/proc/${id}/environ`, 'utf8')).toBe('')
    expect(statSync(socket).mode & 0o777).toBe(0o700)
    expect(statSync(dirname(socket)).mode & 0o777).toBe(0o700)

    const libc = dlopen('libc.so.6', { prctl: { args: [FFIType.i32], returns: FFIType.i32 } })
    const PR_GET_DUMPABLE = 3
    expect(libc.symbols.prctl(PR_GET_DUMPABLE)).toBe(0)
  })

  it('checks the very body that the route then reads', async () => {
    const schedule = `/api/c/${cem.connectionId}/scheduled-jobs/queue/order-processing`
    const often = JSON.stringify({
      schedulerId: 'often',
      name: 'x',
      schedule: { type: 'every', everyMs: 1_000 },
    })
    const post = async (body: string | Uint8Array) => {
      const response = await server.app.request(`${DEMO}${schedule}`, {
        method: 'POST',
        headers: { Cookie: cem.cookie, Origin: DEMO, 'Content-Type': 'application/json' },
        body,
      })
      return { status: response.status, body: await response.text() }
    }
    const bytes = new TextEncoder().encode(often)
    for (const body of [
      often,
      // `Request.json()` skips a byte order mark, and a parser that does not would see no JSON.
      new Uint8Array([0xef, 0xbb, 0xbf, ...bytes]),
      // The last one of two counts.
      often.replace('"everyMs"', '"everyMs":60000,"everyMs"'),
    ]) {
      expect(await post(body)).toMatchObject({
        status: 400,
        body: expect.stringContaining('ten seconds'),
      })
    }
    expect(await post(`${often}x`)).toMatchObject({
      status: 400,
      body: expect.stringContaining('demo_invalid'),
    })
    const kept = await cem.call('GET', schedule)
    expect(JSON.stringify(kept.body)).not.toContain('often')
  })

  it('does not let somebody who sends very slowly keep others waiting', async () => {
    const parts: ReadableStreamDefaultController[] = []
    const slow = Array.from({ length: 8 }, () =>
      server.app.request(`${DEMO}/api/c/${cem.connectionId}/queues/order-processing/jobs`, {
        method: 'POST',
        headers: { Cookie: cem.cookie, Origin: DEMO, 'Content-Type': 'application/json' },
        body: new ReadableStream({ start: (controller) => void parts.push(controller) }),
      })
    )
    const startedAt = performance.now()
    expect((await ben.call('GET', '/api/connections')).status).toBe(200)
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    for (const part of parts) part.close()
    // An empty body is no job.
    for (const { status } of await Promise.all(slow)) expect(status).toBe(400)
  })

  it('has only the queues of the shop, whatever name somebody asks for', async () => {
    const base = `/api/c/${cem.connectionId}`
    for (const [method, path, body] of [
      ['GET', 'queues/made-up'],
      ['GET', 'queues/made-up/jobs'],
      ['POST', 'queues/made-up/jobs', { name: 'x', data: {} }],
      ['POST', 'queues/made-up/pause'],
      ['GET', 'scheduled-jobs/queue/made-up'],
    ] as const) {
      const answer = await cem.call(method, `${base}/${path}`, body)
      expect({ path, status: answer.status }).toEqual({ path, status: 404 })
    }
    const rule = {
      name: 'x',
      type: 'failure_threshold',
      config: { count: 1, windowMinutes: 5 },
    }
    const { rules } = (await cem.call('GET', `${base}/alerts/rules`)).body
    for (const names of [
      { queueName: 'made-up' },
      { queueFilterMode: 'include', filterQueueNames: ['order-processing', 'made-up'] },
    ]) {
      const created = await cem.call('POST', `${base}/alerts/rules`, { ...rule, ...names })
      const changed = await cem.call('PATCH', `${base}/alerts/rules/${rules[0].id}`, names)
      expect([created.status, changed.status]).toEqual([400, 400])
    }
    const store = new Redis(demoRedisOptions(demoRedisUrl(leaseIdOf(cem))))
    const [, keys] = await store.scan(0, 'MATCH', '*made-up*', 'COUNT', 10_000)
    store.disconnect()
    expect(keys).toEqual([])
  })

  describe('with the password of an account, which nobody gets', () => {
    let options: RedisOptions
    let redis: Redis
    let bensKey: string
    let bensDatabase: number

    beforeAll(async () => {
      options = demoRedisOptions(demoRedisUrl(leaseIdOf(ann)))
      const bens = demoRedisOptions(demoRedisUrl(leaseIdOf(ben)))
      redis = new Redis(options)
      const other = new Redis(bens)
      const [, keys] = await other.scan(0, 'COUNT', 10)
      bensKey = keys[0] ?? ''
      expect(await other.exists(bensKey)).toBe(1)
      other.disconnect()
      bensDatabase = bens.db ?? 0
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

    it('cannot even look at which keys another account has', async () => {
      // A database lists the names of its keys to everybody who may select it.
      for (const database of [0, bensDatabase]) {
        await expect(redis.select(database)).rejects.toThrow(/NOPERM/)
        await expect(redis.eval(`return redis.call('SELECT', '${database}')`, 0)).rejects.toThrow(
          /NOPERM|ACL/
        )
        await expect(redis.multi().select(database).dbsize().exec()).rejects.toThrow(/EXECABORT/)
      }
      await redis.select(options.db ?? -1)
      const [, keys] = await redis.scan(0, 'COUNT', 10_000)
      expect(keys.length).toBeGreaterThan(0)
      expect(keys).not.toContain(bensKey)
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
