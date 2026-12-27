import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type net from 'node:net'
import {
  CONNECT_PATH,
  encodeFrame,
  encodeJson,
  FrameType,
  HEADER_HAVE,
  HEADER_PROTOCOL,
  SocketClose,
} from '@durabull/redis-connector/protocol'
import { Redis } from 'ioredis'
import { addressKey } from './gateway'
import type { ConnectorHub } from './hub'
import { createIoRedisConnector } from './ioredis-connector'
import {
  bulk,
  CONNECTION_A,
  CONNECTION_B,
  type FakeRedis,
  fakeRedis,
  MemoryRepository,
  type RunningGateway,
  runConnector,
  runGateway,
  SECRET,
  until,
} from './testing'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
})

async function start(
  repository = new MemoryRepository(),
  options: Parameters<typeof runGateway>[1] = {}
): Promise<RunningGateway> {
  const running = await runGateway(repository, options)
  cleanup.push(() => running.stop())
  return running
}

function connect(...args: Parameters<typeof runConnector>) {
  const running = runConnector(...args)
  cleanup.push(() => running.connector.stop())
  return running
}

async function redisServer(...args: Parameters<typeof fakeRedis>): Promise<FakeRedis> {
  const redis = await fakeRedis(...args)
  cleanup.push(() => redis.close())
  return redis
}

function client(hub: ConnectorHub, id = CONNECTION_A) {
  const redis = new Redis({
    Connector: createIoRedisConnector(id, hub),
    lazyConnect: true,
    maxRetriesPerRequest: null,
    retryStrategy: (attempt) => (attempt > 3 ? null : 20),
  })
  redis.on('error', () => {})
  cleanup.push(() => redis.disconnect())
  return redis
}

/** The connections to Redis that a connector has open. */
function redisSockets(connector: unknown): net.Socket[] {
  const { links } = connector as {
    links: Set<{ link: { streams: Map<number, { socket: net.Socket | null }> } | null }>
  }
  return [...links].flatMap(({ link }) =>
    [...(link?.streams.values() ?? [])].flatMap(({ socket }) => socket ?? [])
  )
}

async function handshake(url: string, headers: Record<string, string>) {
  const response = await fetch(`${url}${CONNECT_PATH}`, {
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      [HEADER_PROTOCOL]: '1',
      ...headers,
    },
  })
  const { code } = (await response.json()) as { code: string }
  return { status: response.status, code }
}

describe('login', () => {
  test('happens before the upgrade, and a wrong secret looks like an unknown connection', async () => {
    const repository = new MemoryRepository()
    const token = repository.allow(CONNECTION_A)
    const { url, hub } = await start(repository)
    const wrong = token.replace(SECRET, 'x'.repeat(43))
    const unknown = token.replace(CONNECTION_A, CONNECTION_B)
    const denied = { status: 401, code: 'invalid_token' }
    expect(await handshake(url, {})).toEqual(denied)
    expect(await handshake(url, { Authorization: 'Bearer nonsense' })).toEqual(denied)
    expect(repository.lookups).toBe(0)
    expect(await handshake(url, { Authorization: `Bearer ${wrong}` })).toEqual(denied)
    expect(await handshake(url, { Authorization: `Bearer ${unknown}` })).toEqual(denied)
    expect(hub.size).toBe(0)
  })

  test('refuses disabled and paused connections and unsupported versions with a reason', async () => {
    const repository = new MemoryRepository()
    const { url } = await start(repository)
    const authorized = { Authorization: `Bearer ${repository.allow(CONNECTION_A)}` }
    expect((await handshake(url, { ...authorized, [HEADER_PROTOCOL]: '0' })).code).toBe(
      'upgrade_required'
    )
    repository.allow(CONNECTION_A, SECRET, { enabled: false })
    expect((await handshake(url, authorized)).code).toBe('connection_disabled')
    repository.allow(CONNECTION_A, SECRET, { suspended: true })
    expect((await handshake(url, authorized)).code).toBe('connection_suspended')
  })

  test('refuses organizations the switch does not name', async () => {
    const repository = new MemoryRepository()
    const { url, hub } = await start(repository, { isAllowed: (id) => id === CONNECTION_B })
    const denied = { Authorization: `Bearer ${repository.allow(CONNECTION_A)}` }
    expect(await handshake(url, denied)).toEqual({ status: 403, code: 'not_available' })
    connect(url, repository.allow(CONNECTION_B, 'b'.repeat(43)), 'redis://127.0.0.1:1')
    await until(() => hub.isOnline(CONNECTION_B), 'named organization')
  })

  test('limits attempts per address before asking the database', async () => {
    const repository = new MemoryRepository()
    const { url } = await start(repository, {
      clientAddress: (request) => request.headers.get('x-test-address'),
    })
    const attempt = (address: string, index: number) =>
      handshake(url, {
        'x-test-address': address,
        Authorization: `Bearer dbrc_${CONNECTION_A}_${String(index).padStart(43, '0')}`,
      })
    const codes: string[] = []
    for (let i = 0; i < 40; i += 1) codes.push((await attempt('a', i)).code)
    expect(codes.filter((code) => code === 'invalid_token').length).toBeLessThanOrEqual(31)
    expect(codes.at(-1)).toBe('rate_limited')
    expect(repository.lookups).toBeLessThanOrEqual(31)
    expect((await attempt('b', 99)).code).toBe('invalid_token')
  })

  test('counts an IPv6 network as one address, and IPv4 addresses one by one', async () => {
    const { url } = await start(undefined, {
      clientAddress: (request) => request.headers.get('x-test-address'),
    })
    const attempt = async (address: string) =>
      (await handshake(url, { 'x-test-address': address })).code
    for (let i = 0; i < 40; i += 1) await attempt(`2001:db8:1:2:${i.toString(16)}::1`)
    expect(await attempt('2001:db8:1:2:ffff::9')).toBe('rate_limited')
    expect(await attempt('2001:db8:1:3::1')).toBe('invalid_token')
    for (let i = 0; i < 40; i += 1) await attempt(`::ffff:192.0.2.${i}`)
    expect(await attempt('::ffff:192.0.2.99')).toBe('invalid_token')
  })

  test.each([
    ['192.0.2.7', '192.0.2.7'],
    ['::ffff:192.0.2.7', '192.0.2.7'],
    ['::FFFF:c000:0207', '192.0.2.7'],
    ['0:0:0:0:0:ffff:192.0.2.7', '192.0.2.7'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002::', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['fe80::1%en0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['unknown', 'unknown'],
    ['not:an:address', 'not:an:address'],
  ])('counts attempts from %s under %s', (address, key) => {
    expect(addressKey(address)).toBe(key)
  })

  test('WebSocket pings count as frames', async () => {
    const repository = new MemoryRepository()
    const { url, hub } = await start(repository, {
      limits: { frames: { capacity: 100, refillPerSecond: 1 } },
    })
    const socket = new WebSocket(`${url.replace('http', 'ws')}${CONNECT_PATH}`, {
      headers: {
        [HEADER_PROTOCOL]: '1',
        authorization: `Bearer ${repository.allow(CONNECTION_A)}`,
      },
    } as never)
    cleanup.push(() => socket.close())
    let code = 0
    socket.onclose = (event) => {
      code = event.code
    }
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    for (let i = 0; i < 50; i += 1) socket.ping()
    await Bun.sleep(50)
    expect(hub.isOnline(CONNECTION_A)).toBe(true)
    for (let i = 0; i < 100; i += 1) socket.ping()
    await until(() => code !== 0, 'closed')
    expect(code).toBe(SocketClose.ProtocolError)
  })

  test('has a limit on connectors in total', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub, gateway } = await start(repository, { limits: { sessions: 1 } })
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.size === 1, 'first connector')
    const second = { Authorization: `Bearer ${repository.allow(CONNECTION_B)}` }
    expect(await handshake(url, second)).toEqual({ status: 503, code: 'full' })
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Two minutes, and one line for the owner of the server.
      for (let i = 0; i < 24; i += 1) await gateway.tick()
      const lines = warn.mock.calls.map(([line]) => String(line))
      expect(lines.filter((line) => line.includes('No room: refused 1 connectors')).length).toBe(1)
    } finally {
      warn.mockRestore()
    }
  })

  test('the organization with the most connectors gives way to one with fewer', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository, { limits: { sessions: 5 } })
    const id = (index: number) => CONNECTION_A.slice(0, -1) + index
    const join = async (index: number, organizationId: string) => {
      const token = repository.allow(id(index), SECRET, { organizationId })
      const running = connect(url, token, redis.url, { refusedRetryMs: 60_000 })
      await until(() => running.connector.instances.length === 1, `connector ${index}`)
      return running
    }
    const small = await join(0, 'small')
    const large = [
      await join(1, 'large'),
      await join(2, 'large'),
      await join(3, 'large'),
      await join(4, 'large'),
    ]
    const newcomer = await join(5, 'newcomer')
    const online = (all: (typeof small)[]) =>
      all.filter(({ connector }) => connector.instances.length === 1).length
    await until(() => online(large) === 3, 'one of the four gave way')
    expect(online([small, newcomer])).toBe(2)
    expect(hub.size).toBe(5)
    const why = large.flatMap(({ log }) => log).filter((line) => line.includes('no room for more'))
    expect(why.length).toBe(1)
    // The one that gave way does not push anybody out when it returns.
    const back = {
      Authorization: `Bearer ${repository.allow(id(6), SECRET, { organizationId: 'large' })}`,
    }
    expect(await handshake(url, back)).toEqual({ status: 503, code: 'full' })
  })

  test('a refused connector says why, tries again and gets the next free place', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository, { limits: { sessions: 1 } })
    const first = connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.size === 1, 'first connector')
    const second = connect(url, repository.allow(CONNECTION_B), redis.url)
    await until(() => second.log.some((line) => line.includes('no room for more')), 'the reason')
    // The server asks for a minute, which is too long for a test.
    const waiting = second.connector as unknown as {
      timer: ReturnType<typeof setTimeout> | null
      notBefore: number
      schedule(ms: number): void
    }
    first.connector.stop()
    await until(() => hub.size === 0, 'a free place')
    await until(() => waiting.timer !== null, 'the next attempt')
    clearTimeout(waiting.timer as ReturnType<typeof setTimeout>)
    waiting.timer = null
    expect(waiting.notBefore).toBeGreaterThan(Date.now() + 30_000)
    waiting.notBefore = 0
    waiting.schedule(0)
    await until(() => hub.isOnline(CONNECTION_B), 'second connector')
  })

  test('organizations the switch does not name take no place, however many there are', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository, {
      limits: { sessions: 1 },
      isAllowed: (id) => id === CONNECTION_B,
      clientAddress: () => crypto.randomUUID(),
    })
    const others = Array.from({ length: 100 }, (_, i) =>
      repository.allow(CONNECTION_A.slice(0, -3) + String(100 + i))
    )
    const refused = Promise.all(
      others.map((token) => handshake(url, { Authorization: `Bearer ${token}` }))
    )
    connect(url, repository.allow(CONNECTION_B), redis.url)
    await until(() => hub.isOnline(CONNECTION_B), 'the named organization')
    for (const { code } of await refused) expect(['not_available', 'busy']).toContain(code)
    // Also now that the server is full, which is not why they are refused.
    const late = await handshake(url, { Authorization: `Bearer ${others[0]}` })
    expect(late.code).toBe('not_available')
    expect(hub.connectionIds).toEqual([CONNECTION_B])
  })

  test('a connector that lost its network gets its place back when there is no other', async () => {
    const repository = new MemoryRepository()
    const { url, hub } = await start(repository, { limits: { sessions: 1, probeMs: 50 } })
    const authorized = { Authorization: `Bearer ${repository.allow(CONNECTION_A)}` }
    const net = await import('node:net')
    // Never answers a ping, like a socket whose other end is gone.
    const gone = net.connect(Number(new URL(url).port), '127.0.0.1')
    cleanup.push(() => gone.destroy())
    gone.write(
      `GET ${CONNECT_PATH} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `${HEADER_PROTOCOL}: 1\r\nAuthorization: ${authorized.Authorization}\r\n\r\n`
    )
    await until(() => hub.size === 1, 'the first socket')
    const [old] = hub.all()
    expect(await handshake(url, authorized)).toEqual({ status: 503, code: 'full' })
    await Bun.sleep(60)
    const redis = await redisServer()
    connect(url, authorized.Authorization.slice(7), redis.url)
    await until(() => hub.size === 1 && hub.all()[0] !== old, 'the new socket')
    expect(old?.isOpen).toBe(false)
  })

  test('but one that answers keeps its place', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository, { limits: { sessions: 1, probeMs: 20 } })
    const token = repository.allow(CONNECTION_A)
    connect(url, token, redis.url)
    await until(() => hub.size === 1, 'online')
    const [session] = hub.all()
    for (let i = 0; i < 3; i += 1) {
      expect((await handshake(url, { Authorization: `Bearer ${token}` })).code).toBe('full')
      await Bun.sleep(40)
    }
    expect(session?.isOpen).toBe(true)
  })

  test('a connector that is told to wait does so, also when it was about to connect again', async () => {
    const token = new MemoryRepository().allow(CONNECTION_A)
    // Every wait is as long as it can be.
    const random = spyOn(Math, 'random').mockReturnValue(1)
    cleanup.push(() => random.mockRestore())
    const sockets: Bun.ServerWebSocket<undefined>[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, bun) =>
        bun.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 }),
      websocket: {
        message() {},
        open(ws) {
          sockets.push(ws)
          ws.sendBinary(encodeJson(FrameType.Welcome, { instance: 'only' }))
        },
      },
    })
    cleanup.push(() => server.stop(true))
    const { log } = connect(`http://127.0.0.1:${server.port}`, token, 'redis://unused', {
      retryBaseMs: 400,
      refusedRetryMs: 60_000,
    })
    await until(() => log.some((line) => line.includes('Connected')), 'connected')
    // Now it plans to connect again in 400 ms.
    sockets[0]?.sendBinary(encodeFrame(FrameType.Drain, 0))
    sockets[0]?.close(SocketClose.Full)
    await until(() => log.some((line) => line.includes('no room')), 'told to wait')
    await Bun.sleep(600)
    expect(sockets.length).toBe(1)
  })

  test('nor does it come back early when its other connection is lost meanwhile', async () => {
    const token = new MemoryRepository().allow(CONNECTION_A)
    const sockets: Bun.ServerWebSocket<undefined>[] = []
    let logins = 0
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, bun) => {
        logins += 1
        if (logins === 1 && bun.upgrade(request, { data: undefined })) return undefined
        return Response.json({ code: 'busy' }, { status: 503, headers: { 'Retry-After': '30' } })
      },
      websocket: {
        message() {},
        open(ws) {
          sockets.push(ws)
          ws.sendBinary(encodeJson(FrameType.Welcome, { instance: 'one' }))
          ws.sendBinary(encodeJson(FrameType.Peers, { instances: ['one', 'two'] }))
        },
      },
    })
    cleanup.push(() => server.stop(true))
    const { log } = connect(`http://127.0.0.1:${server.port}`, token, 'redis://unused')
    await until(() => log.some((line) => line.includes('Cannot connect')), 'refused')
    sockets[0]?.terminate()
    await until(() => log.some((line) => line.includes('Disconnected')), 'lost')
    // Without the 30 seconds it would be back within 100 ms.
    await Bun.sleep(400)
    expect(logins).toBe(2)
  })

  /** Says what a test wants it to say, and when. */
  async function scripted(open: (socket: Bun.ServerWebSocket<undefined>, index: number) => void) {
    const sockets: Bun.ServerWebSocket<undefined>[] = []
    const closed: number[] = []
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, bun) =>
        bun.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 }),
      websocket: {
        message() {},
        open(ws) {
          sockets.push(ws)
          open(ws, sockets.length - 1)
        },
        close(ws) {
          closed.push(sockets.indexOf(ws))
        },
      },
    })
    cleanup.push(() => server.stop(true))
    return { url: `http://127.0.0.1:${server.port}`, sockets, closed }
  }
  const greet = (socket: Bun.ServerWebSocket<undefined>, instance: string) => {
    socket.sendBinary(encodeJson(FrameType.Welcome, { instance }))
    socket.sendBinary(encodeJson(FrameType.Peers, { instances: ['old', 'new'] }))
  }

  test('during a deploy it waits for the welcome instead of opening a second socket', async () => {
    const token = new MemoryRepository().allow(CONNECTION_A)
    const { url, sockets } = await scripted((socket, index) => {
      if (index === 0) greet(socket, 'old')
    })
    const { connector } = connect(url, token, 'redis://unused')
    await until(() => sockets.length === 2, 'a socket to the new release')
    // The welcome is still on its way. Every retry of the connector is due within 100 ms.
    await Bun.sleep(300)
    expect(sockets.length).toBe(2)
    greet(sockets[1] as Bun.ServerWebSocket<undefined>, 'new')
    await until(() => connector.instances.length === 2, 'both')
    await Bun.sleep(300)
    expect(sockets.length).toBe(2)
  })

  test('it looks for the next instance as soon as it knows the last one', async () => {
    const token = new MemoryRepository().allow(CONNECTION_A)
    const { url, sockets } = await scripted((socket, index) => {
      if (index === 0) greet(socket, 'other')
    })
    const { connector } = connect(url, token, 'redis://unused')
    await until(() => sockets.length === 2, 'a second socket')
    // Only the welcome: nothing else makes it look again.
    sockets[1]?.sendBinary(encodeJson(FrameType.Welcome, { instance: 'old' }))
    await until(() => sockets.length === 3, 'a third socket')
    sockets[2]?.sendBinary(encodeJson(FrameType.Welcome, { instance: 'new' }))
    await until(() => connector.instances.length === 3, 'all three')
  })

  test('a server that never says welcome is given up, and does not end the search', async () => {
    const token = new MemoryRepository().allow(CONNECTION_A)
    const { url, sockets, closed } = await scripted((socket, index) => {
      if (index === 0) greet(socket, 'old')
      if (index === 3) greet(socket, 'new')
    })
    const { connector } = connect(url, token, 'redis://unused', { welcomeMs: 300 })
    await until(() => connector.instances.length === 2, 'both')
    await until(() => closed.length === 2, 'both that said nothing closed')
    expect(closed).toEqual([1, 2])
    // The deadline is over for those that were welcomed too.
    await Bun.sleep(500)
    expect(connector.instances).toEqual(['old', 'new'])
    expect(sockets.length).toBe(4)
  })

  test('a token that is replaced during the login does not stay connected', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository)
    const token = repository.allow(CONNECTION_A)
    let raced = false
    repository.beforeAccess = async () => {
      if (raced) return
      raced = true
      repository.allow(CONNECTION_A, 'n'.repeat(43))
      hub.revoke(CONNECTION_A, SocketClose.TokenRevoked)
    }
    const { log } = connect(url, token, redis.url)
    await until(() => log.some((line) => line.includes('replaced or revoked')), 'revoked')
    await until(() => hub.size === 0, 'no session left')
  })

  test('nor when the database fails right after that', async () => {
    const repository = new MemoryRepository()
    const { url, hub } = await start(repository)
    const token = repository.allow(CONNECTION_A)
    let online = 0
    hub.onOnline(() => {
      online += 1
    })
    repository.beforeAccess = async () => {
      if (repository.lookups > 1) throw new Error('database is away')
      hub.revoke(CONNECTION_A, SocketClose.TokenRevoked)
    }
    connect(url, token, 'redis://127.0.0.1:1')
    await until(() => repository.lookups > 1, 'second look')
    await Bun.sleep(50)
    expect(hub.size).toBe(0)
    expect(online).toBe(0)
  })
})

describe('two instances', () => {
  test('a check that began before a token was replaced leaves the new connector alone', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub, gateway } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    let release = () => {}
    const delayed = new Promise<void>((resolve) => {
      release = resolve
    })
    const { lookups } = repository
    repository.beforeAccess = () =>
      repository.lookups === lookups + 1 ? delayed : Promise.resolve()
    repository.instances.set(gateway.instanceId, 7)
    const check = gateway.tick()
    await until(() => repository.lookups > lookups, 'check in progress')
    const token = repository.allow(CONNECTION_A, 'n'.repeat(43))
    hub.revoke(CONNECTION_A, SocketClose.TokenRevoked)
    connect(url, token, redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'new connector')
    const [session] = hub.all()
    release()
    await check
    expect(hub.all()).toEqual([session as never])
    expect(session?.isOpen).toBe(true)
  })

  test.each([
    'somebody else online',
    'nobody online',
  ])('a token revoked on one does not survive a login that waits on the other, with %s', async (others) => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const a = await start(repository)
    const b = await start(repository)
    if (others === 'somebody else online') {
      connect(b.url, repository.allow(CONNECTION_B, 'b'.repeat(43)), redis.url)
      await until(() => b.hub.isOnline(CONNECTION_B), 'other connector')
    }

    let release = () => {}
    const delayed = new Promise<void>((resolve) => {
      release = resolve
    })
    let waiting = false
    repository.beforeAccess = async () => {
      if (waiting) return
      waiting = true
      await delayed
    }
    const online: string[] = []
    b.hub.onOnline((id) => online.push(id))
    connect(b.url, repository.allow(CONNECTION_A), redis.url)
    await until(() => waiting, 'login in progress')
    repository.rows.delete(CONNECTION_A)
    a.hub.revoke(CONNECTION_A, SocketClose.TokenRevoked)
    await until(() => repository.instances.get(b.gateway.instanceId) === 1, 'announced')
    await b.gateway.tick()
    release()
    await Bun.sleep(200)
    expect(online).toEqual([])
    expect(b.hub.isOnline(CONNECTION_A)).toBe(false)
    expect(b.hub.isOnline(CONNECTION_B)).toBe(others === 'somebody else online')
  })
})

describe('Redis through the tunnel', () => {
  test('carries commands, large values and derived clients', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url.replace('//', '//user:pw@'))
    await until(() => hub.isOnline(CONNECTION_A), 'online')

    const direct = client(hub)
    expect(await direct.ping()).toBe('PONG')
    const large = 'ä'.repeat(1_500_000)
    expect(await direct.echo(large)).toBe(large)

    const derived = direct.duplicate()
    derived.on('error', () => {})
    cleanup.push(() => derived.disconnect())
    expect(await derived.ping()).toBe('PONG')
    expect(redis.sockets.size).toBe(2)
    // The connector logs in; nothing Durabull sends contains a credential.
    expect(redis.commands.filter(([name]) => name === 'AUTH').length).toBeGreaterThan(0)

    await direct.quit()
    derived.disconnect()
    await until(() => redis.sockets.size === 0, 'Redis connections closed')
    expect(hub.budget.streams.size).toBe(0)
    expect(hub.budget.unsent).toBe(0)
  })

  test('keeps organizations apart', async () => {
    const repository = new MemoryRepository()
    const answer = (name: string) => (args: string[]) =>
      args[0] === 'get' ? bulk(name) : undefined
    const [redisA, redisB] = [await redisServer(answer('A')), await redisServer(answer('B'))]
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redisA.url)
    connect(url, repository.allow(CONNECTION_B, 'b'.repeat(43)), redisB.url)
    await until(() => hub.size === 2, 'both online')
    const [a, b] = [client(hub, CONNECTION_A), client(hub, CONNECTION_B)]
    expect(await Promise.all([a.get('x'), b.get('x')])).toEqual(['A', 'B'])
    hub.revoke(CONNECTION_A)
    expect(hub.isOnline(CONNECTION_B)).toBe(true)
    expect(await b.get('x')).toBe('B')
  })

  test('a slow reader holds Redis back instead of filling memory', async () => {
    const repository = new MemoryRepository()
    const size = 15 * 1024 * 1024
    const redis = await redisServer((args) =>
      args[0] === 'big' ? bulk(Buffer.alloc(size, 120)) : undefined
    )
    const { url, hub } = await start(repository)
    const { connector } = connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')

    const stream = hub.openStream(CONNECTION_A)
    if (!stream) throw new Error('no stream')
    await new Promise((resolve) => stream.once('connect', resolve))
    stream.write('*1\r\n$3\r\nbig\r\n')
    // Nobody reads yet, so only the window arrives.
    await until(() => stream.heldCost > 0, 'the beginning')
    // What is not read is in Redis or in the network buffers of the system, which on Linux can take all of
    // it. So look at the connector: it has to stop reading, after the window and a read or two of 512 KiB.
    const [socket] = redisSockets(connector)
    let read = -1
    while (read !== socket?.bytesRead) {
      read = socket?.bytesRead ?? 0
      await Bun.sleep(200)
    }
    expect(read).toBeGreaterThan(256 * 1024)
    expect(read).toBeLessThan(size / 4)
    expect(stream.heldCost).toBeLessThan(size / 4)

    let received = 0
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
    })
    await until(() => received === size + `$${size}\r\n\r\n`.length, 'everything arrived')
    stream.destroy()
  })

  test('says that Redis, not the connector, is the problem', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer((args) =>
      args[0] === 'AUTH' ? '-WRONGPASS invalid\r\n' : undefined
    )
    const { url, hub } = await start(repository)
    const { log } = connect(url, repository.allow(CONNECTION_A), redis.url.replace('//', '//:pw@'))
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const errors: Error[] = []
    const direct = client(hub)
    direct.on('error', (error) => errors.push(error))
    await expect(direct.connect()).rejects.toThrow()
    expect(errors[0]).toMatchObject({ problem: 'connector_redis_auth' })
    expect(log.join('\n')).toContain('refused the user name or password')
    expect(log.join('\n')).not.toContain('pw')
  })

  test('a reply over the limit fails its command with the reason, then the organization waits', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer((args) =>
      args[0] === 'get' ? bulk('x'.repeat(200_000)) : undefined
    )
    const { url, hub } = await start(repository, {
      limits: { replyCost: 100_000, pauseMs: 60_000 },
    })
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    await expect(client(hub).get('x')).rejects.toThrow('too large for the private Redis connector')
    const errors: Error[] = []
    const next = client(hub)
    next.on('error', (error) => errors.push(error))
    await expect(next.connect()).rejects.toThrow()
    expect(errors[0]).toMatchObject({ problem: 'connector_limit' })
    // As if the time had passed.
    hub.limits.pauseMs = 0
    hub.budget.pause(CONNECTION_A)
    expect(await client(hub).ping()).toBe('PONG')
  })

  test('says that all connections are busy, not that the connector is offline', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository, { limits: { streamsPerSession: 2 } })
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    await Promise.all([client(hub).ping(), client(hub).ping()])
    const errors: Error[] = []
    const third = client(hub)
    third.on('error', (error) => errors.push(error))
    await expect(third.connect()).rejects.toThrow()
    expect(errors[0]).toMatchObject({ problem: 'connector_busy' })
    expect(errors[0]?.message).toContain('online, but all of its Redis connections are in use')
  })

  test('says that Durabull has no room, and serves a client whose stream gave way again', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository, { limits: { streams: 1, idleMs: 50 } })
    connect(url, repository.allow(CONNECTION_A), redis.url)
    connect(url, repository.allow(CONNECTION_B), redis.url)
    await until(() => hub.size === 2, 'online')
    const first = client(hub)
    await first.ping()
    const refused = new Redis({
      Connector: createIoRedisConnector(CONNECTION_B, hub),
      lazyConnect: true,
      retryStrategy: () => null,
    })
    const errors: Error[] = []
    refused.on('error', (error) => errors.push(error))
    await expect(refused.connect()).rejects.toThrow()
    expect(errors[0]).toMatchObject({ problem: 'connector_busy' })
    expect(errors[0]?.message).toContain('Durabull has no room')
    await Bun.sleep(60)
    first.on('error', () => first.disconnect())
    expect(await client(hub, CONNECTION_B).ping()).toBe('PONG')
    expect(hub.budget.streams.size).toBe(1)
    await Bun.sleep(60)
    expect(await client(hub).ping()).toBe('PONG')
  })

  test.each([
    'tunnel',
    'redis',
  ])('a derived client does not repeat a command when the %s goes', async (what) => {
    const repository = new MemoryRepository()
    let adds = 0
    const redis = await redisServer((args, socket) => {
      if (args[0] !== 'incr') return undefined
      adds += 1
      if (what === 'redis') socket.end()
      else for (const session of hub.all()) session.close(SocketClose.Restart)
      return null
    })
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const derived = client(hub).duplicate({ retryStrategy: () => 50 })
    derived.on('error', () => {})
    cleanup.push(() => derived.disconnect())
    await derived.ping()
    const result = await Promise.race([
      derived.incr('x').catch((error: Error) => error),
      Bun.sleep(1_000),
    ])
    expect(adds).toBe(1)
    expect(result).toBeInstanceOf(Error)
  })

  test('a derived client that had nothing open connects again', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const derived = client(hub).duplicate({ retryStrategy: () => 50 })
    derived.on('error', () => {})
    cleanup.push(() => derived.disconnect())
    await derived.ping()
    for (const socket of redis.sockets) socket.end()
    await until(() => derived.status !== 'ready', 'closed')
    expect(await derived.ping()).toBe('PONG')
  })

  test('a connection that ended during the greeting of ioredis is opened again', async () => {
    const repository = new MemoryRepository()
    let greetings = 0
    const redis = await redisServer((args, socket) => {
      if (args[0] !== 'client') return undefined
      greetings += 1
      if (greetings > 1) return undefined
      socket.end()
      return null
    })
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const derived = client(hub).duplicate({ retryStrategy: () => 50 })
    derived.on('error', () => {})
    cleanup.push(() => derived.disconnect())
    expect(await derived.ping()).toBe('PONG')
    expect(greetings).toBeGreaterThan(1)
  })

  test('a derived client does not repeat a command after an answer nobody asked for', async () => {
    const repository = new MemoryRepository()
    let adds = 0
    const redis = await redisServer((args) => {
      if (args[0] !== 'incr') return undefined
      adds += 1
      return ':1\r\n+extra\r\n'
    })
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const derived = client(hub).duplicate({ retryStrategy: () => 50 })
    derived.on('error', () => {})
    cleanup.push(() => derived.disconnect())
    await derived.ping()
    await expect(derived.incr('x')).rejects.toThrow('nobody asked for')
    await Bun.sleep(150)
    expect(adds).toBe(1)
  })

  test('a malicious Redis loses its stream, not the connector', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer((args) =>
      args[0] === 'get' ? `$${1024 * 1024 * 1024}\r\n` : undefined
    )
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const direct = client(hub)
    direct.on('error', () => direct.disconnect())
    await expect(direct.get('x')).rejects.toThrow()
    expect(hub.isOnline(CONNECTION_A)).toBe(true)
  })
})

describe('coming and going', () => {
  test('the connector returns after losing its socket, and waiting requests go on', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const direct = client(hub)
    await direct.ping()
    for (const session of hub.all()) session.close(1001)
    for (const session of hub.all()) hub.remove(session)
    expect(hub.isOnline(CONNECTION_A)).toBe(false)
    await hub.waitUntilOnline(CONNECTION_A)
    expect(await client(hub).ping()).toBe('PONG')
  })

  test('without a reason to expect the connector nothing waits', async () => {
    const { hub } = await start(undefined, { limits: { startupGraceMs: 0 } })
    const before = performance.now()
    await expect(hub.waitUntilOnline(CONNECTION_A)).rejects.toThrow('offline')
    expect(performance.now() - before).toBeLessThan(100)
  })

  test('waiting ends, and is limited in number', async () => {
    const { hub } = await start(undefined, { limits: { waitMs: 50, waiters: 2 } })
    const waits = [1, 2, 3].map(() => hub.waitUntilOnline(CONNECTION_A).catch(() => 'offline'))
    expect(await Promise.all(waits)).toEqual(['offline', 'offline', 'offline'])
    // It did not come. A page or a monitor asking for 100 queues must not wait 100 times.
    const before = performance.now()
    await hub.waitUntilOnline(CONNECTION_A).catch(() => {})
    expect(performance.now() - before).toBeLessThan(40)
  })

  test('requests for one connection cannot take the places of all others', async () => {
    const { hub } = await start(undefined, {
      limits: { waitMs: 60_000, waiters: 4, waitersPerConnection: 2 },
    })
    const wait = (connectionId: string) => {
      const state = { result: 'waiting' }
      void hub.waitUntilOnline(connectionId).then(
        () => {
          state.result = 'online'
        },
        () => {
          state.result = 'offline'
        }
      )
      return state
    }
    const first = [1, 2, 3, 4].map(() => wait(CONNECTION_A))
    const second = [1, 2].map(() => wait(CONNECTION_B))
    const third = wait('third')
    await Bun.sleep(0)
    expect(first.map(({ result }) => result)).toEqual(['waiting', 'waiting', 'offline', 'offline'])
    expect(second.map(({ result }) => result)).toEqual(['waiting', 'waiting'])
    // The limit for all of them still holds.
    expect(third.result).toBe('offline')
  })

  test('replacing the token ends the socket and commands in progress at once', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer((args) => (args[0] === 'get' ? null : undefined))
    const { url, hub } = await start(repository)
    const { log } = connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    const direct = client(hub)
    await direct.ping()
    const pending = direct.get('never').catch((error: Error) => error)
    const token = repository.allow(CONNECTION_A, 'n'.repeat(43))
    hub.revoke(CONNECTION_A, SocketClose.TokenRevoked)
    expect(hub.isOnline(CONNECTION_A)).toBe(false)
    expect(await pending).toBeInstanceOf(Error)
    await until(() => redis.sockets.size === 0, 'Redis connections closed')
    await until(() => log.some((line) => line.includes('not valid')), 'old token refused')
    expect(hub.size).toBe(0)
    connect(url, token, redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'new token')
  })

  test('changes made anywhere else are noticed by looking at the database', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub, gateway } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    await gateway.tick()
    expect(hub.isOnline(CONNECTION_A)).toBe(true)
    // Another instance disabled the connection and raised the counter.
    repository.allow(CONNECTION_A, SECRET, { enabled: false })
    await repository.announceChange('another')
    await gateway.tick()
    expect(hub.isOnline(CONNECTION_A)).toBe(false)
  })

  test('a change is looked at again when the database failed the first time', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub, gateway } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    repository.allow(CONNECTION_A, SECRET, { enabled: false })
    await repository.announceChange('another')
    repository.beforeAccess = async () => {
      throw new Error('database is away')
    }
    await gateway.tick()
    expect(hub.isOnline(CONNECTION_A)).toBe(true)
    repository.beforeAccess = async () => {}
    await gateway.tick()
    expect(hub.isOnline(CONNECTION_A)).toBe(false)
  })

  test('without the database, sockets stay', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub, gateway } = await start(repository)
    connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.isOnline(CONNECTION_A), 'online')
    repository.beforeAccess = () => Promise.reject(new Error('database down'))
    await repository.announceChange('another')
    await gateway.tick()
    expect(hub.isOnline(CONNECTION_A)).toBe(true)
  })

  test('a fifth connector with one token replaces the oldest', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository)
    const token = repository.allow(CONNECTION_A)
    const running: ReturnType<typeof connect>[] = []
    for (let i = 1; i <= 5; i += 1) {
      running.push(connect(url, token, redis.url, { refusedRetryMs: 60_000 }))
      await until(() => running[i - 1]?.connector.instances.length === 1, `connector ${i}`)
    }
    expect(hub.size).toBe(4)
    await until(() => running[0]?.connector.instances.length === 0, 'oldest replaced')
  })

  test('a silent socket is closed on both sides', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url } = await start(repository)
    const { log, connector } = connect(url, repository.allow(CONNECTION_A), redis.url, {
      silenceLimitMs: 100,
    })
    await until(() => connector.instances.length === 1, 'online')
    await until(() => log.some((line) => line.includes('stopped answering')), 'watchdog')
  })
})

describe('a deploy', () => {
  /** Stands in for the proxy: new connections go to `target`, existing ones stay where they are. */
  async function proxy(target: { port: number }) {
    const { createServer, connect: dial } = await import('node:net')
    const server = createServer((socket) => {
      const upstream = dial(target.port, '127.0.0.1')
      socket.pipe(upstream).pipe(socket)
      for (const end of [socket, upstream]) {
        end.on('error', () => {})
        end.on('close', () => {
          socket.destroy()
          upstream.destroy()
        })
      }
      cleanup.push(() => socket.destroy())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => server.close())
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }

  test('both releases can use the tunnel, then the old one lets go', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const target = { port: 0 }
    const url = await proxy(target)
    const old = await start(repository)
    target.port = old.port
    const { connector, log } = connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => old.hub.isOnline(CONNECTION_A), 'online at the old release')
    const job = client(old.hub)
    await job.ping()

    // The new release runs, but the proxy still sends everything to the old one for a moment.
    const next = await start(repository)
    await old.gateway.tick()
    const early = next.hub.waitUntilOnline(CONNECTION_A)
    await Bun.sleep(60)
    expect(old.hub.size).toBe(1)
    target.port = next.port
    await early
    await until(() => connector.instances.length === 2, 'a socket to both releases')
    expect(await client(next.hub).ping()).toBe('PONG')
    expect(await job.ping()).toBe('PONG')

    // SIGTERM: nothing new, but work in progress keeps its connection.
    old.gateway.beginDrain()
    await Bun.sleep(30)
    expect(await job.ping()).toBe('PONG')
    await old.stop()
    await until(() => connector.instances.length === 1, 'only the new release')
    expect(next.hub.isOnline(CONNECTION_A)).toBe(true)
    expect([...repository.instances.keys()]).toEqual([next.gateway.instanceId])
    expect(log.some((line) => line.startsWith('Disconnected'))).toBe(false)
  })

  test('an instance the connector already has costs neither a login nor a socket', async () => {
    const repository = new MemoryRepository()
    const { url, gateway, hub } = await start(repository)
    const answer = await handshake(url, {
      Authorization: `Bearer ${repository.allow(CONNECTION_A)}`,
      [HEADER_HAVE]: `other,${gateway.instanceId}`,
    })
    expect(answer).toEqual({ status: 409, code: 'already_connected' })
    expect(repository.lookups).toBe(0)
    expect(hub.size).toBe(0)
  })

  test('a restart without warning is survived', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const first = await start(repository)
    const { connector } = connect(first.url, repository.allow(CONNECTION_A), redis.url)
    await until(() => connector.instances.length === 1, 'online')
    await first.stop()
    const second = await start(repository, { port: first.port })
    await second.hub.waitUntilOnline(CONNECTION_A)
  })

  test('a stopped connector goes offline at once and does not return', async () => {
    const repository = new MemoryRepository()
    const redis = await redisServer()
    const { url, hub } = await start(repository)
    const { connector } = connect(url, repository.allow(CONNECTION_A), redis.url)
    await until(() => hub.size === 1, 'online')
    connector.stop()
    await until(() => hub.size === 0, 'offline')
    await Bun.sleep(150)
    expect(hub.size).toBe(0)
  })
})
