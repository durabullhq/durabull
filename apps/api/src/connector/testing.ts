/** Helpers for the connector tests: a scripted Redis, an in-memory store and a running gateway. */
import net from 'node:net'
import type { ConnectorAccess, redisConnectorRepository } from '@durabull/dal'
import { loadConfig } from '@durabull/redis-connector/config'
import { Connector, type ConnectorTimings } from '@durabull/redis-connector/connector'
import { formatConnectorToken } from '@durabull/redis-connector/protocol'
import { ConnectorGateway, type ConnectorGatewayOptions, type ConnectorSocketData } from './gateway'
import { ConnectorHub } from './hub'
import { CONNECTOR_LIMITS, type ConnectorLimits } from './limits'
import { hashConnectorSecret } from './token'

export const CONNECTION_A = '01890a5d-ac96-774b-bcce-b302099a8057'
export const CONNECTION_B = '01890a5d-ac96-774b-bcce-b302099a8058'
export const SECRET = 's'.repeat(43)

export async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`)
    await Bun.sleep(5)
  }
}

export interface FakeRedis {
  url: string
  sockets: Set<net.Socket>
  commands: string[][]
  close(): void
}

/** Speaks enough RESP for ioredis. `answer` returns raw bytes, or null to stay silent. */
export async function fakeRedis(
  answer: (args: string[], socket: net.Socket) => string | Buffer | null | undefined = () =>
    undefined
): Promise<FakeRedis> {
  const sockets = new Set<net.Socket>()
  const commands: string[][] = []
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        const parsed = parseCommand(buffer)
        if (!parsed) return
        buffer = buffer.subarray(parsed.length)
        commands.push(parsed.args)
        const custom = answer(parsed.args, socket)
        if (custom === null) continue
        if (parsed.args[0]?.toLowerCase() === 'quit') socket.end('+OK\r\n')
        else socket.write(custom ?? defaultAnswer(parsed.args))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    sockets,
    commands,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

function parseCommand(buffer: Buffer): { args: string[]; length: number } | null {
  const line = (from: number) => {
    const end = buffer.indexOf('\r\n', from)
    return end < 0
      ? null
      : { value: Number(buffer.toString('latin1', from + 1, end)), end: end + 2 }
  }
  const head = line(0)
  if (!head) return null
  const args: string[] = []
  let at = head.end
  for (let i = 0; i < head.value; i += 1) {
    const size = line(at)
    if (!size || buffer.length < size.end + size.value + 2) return null
    args.push(buffer.toString('utf8', size.end, size.end + size.value))
    at = size.end + size.value + 2
  }
  return { args, length: at }
}

export function bulk(value: string | Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`$${Buffer.byteLength(value)}\r\n`),
    Buffer.from(value),
    Buffer.from('\r\n'),
  ])
}

function defaultAnswer(args: string[]): string | Buffer {
  switch (args[0]?.toLowerCase()) {
    case 'ping':
      return '+PONG\r\n'
    case 'info':
      return bulk('redis_version:8.0.0\r\nmaxmemory_policy:noeviction\r\n')
    case 'echo':
      return bulk(args[1] ?? '')
    default:
      return '+OK\r\n'
  }
}

/** Stands in for the database and records what was written. */
export class MemoryRepository {
  readonly rows = new Map<string, ConnectorAccess>()
  readonly instances = new Map<string, number>()
  readonly seen: string[] = []
  lookups = 0
  /** Runs before a lookup answers, to put something in its way. */
  beforeAccess: () => Promise<void> = async () => {}

  allow(connectionId: string, secret = SECRET, extra: Partial<ConnectorAccess> = {}): string {
    this.rows.set(connectionId, {
      connectionId,
      organizationId: connectionId,
      tokenHash: hashConnectorSecret(secret),
      enabled: true,
      suspended: false,
      ...extra,
    })
    return formatConnectorToken(connectionId, secret)
  }

  async findAccess(ids: string[]): Promise<ConnectorAccess[]> {
    this.lookups += 1
    const found = ids.flatMap((id) => this.rows.get(id) ?? [])
    await this.beforeAccess()
    return found
  }
  async markSeen(ids: string[]): Promise<void> {
    this.seen.push(...ids)
  }
  async heartbeat(id: string): Promise<void> {
    if (!this.instances.has(id)) this.instances.set(id, 0)
  }
  async listInstances() {
    return [...this.instances].map(([id, revision]) => ({ id, revision }))
  }
  async announceChange(from: string): Promise<void> {
    for (const [id, revision] of this.instances) {
      if (id !== from) this.instances.set(id, revision + 1)
    }
  }
  async removeInstance(id: string): Promise<void> {
    this.instances.delete(id)
  }
}

export interface RunningGateway {
  gateway: ConnectorGateway
  hub: ConnectorHub
  url: string
  port: number
  stop(): Promise<void>
}

export async function runGateway(
  repository: MemoryRepository | typeof redisConnectorRepository,
  options: { limits?: Partial<ConnectorLimits>; port?: number; hub?: ConnectorHub } & Partial<
    Pick<
      ConnectorGatewayOptions,
      'isAllowed' | 'shared' | 'tickMs' | 'clientAddress' | 'isSuspended'
    >
  > = {}
): Promise<RunningGateway> {
  const hub = options.hub ?? new ConnectorHub({ ...CONNECTOR_LIMITS, ...options.limits })
  const gateway = new ConnectorGateway({
    hub,
    repository: repository as unknown as ConnectorGatewayOptions['repository'],
    shared: options.shared ?? true,
    isAllowed: options.isAllowed ?? (() => true),
    clientAddress: options.clientAddress ?? (() => null),
    isSuspended:
      options.isSuspended ??
      (async (id) =>
        repository instanceof MemoryRepository && (repository.rows.get(id)?.suspended ?? false)),
    tickMs: options.tickMs ?? 60_000,
  })
  await gateway.start()
  const server = Bun.serve<ConnectorSocketData>({
    port: options.port ?? 0,
    fetch: (request, self) =>
      ConnectorGateway.handles(request)
        ? gateway.upgrade(request, self)
        : new Response('other', { status: 404 }),
    websocket: gateway.websocket,
  })
  return {
    gateway,
    hub,
    url: `http://127.0.0.1:${server.port}`,
    port: server.port as number,
    stop: async () => {
      await gateway.stop()
      await server.stop(true)
    },
  }
}

export interface RunningConnector {
  connector: Connector
  log: string[]
}

export function runConnector(
  durabullUrl: string,
  token: string,
  redisUrl: string,
  timings: Partial<ConnectorTimings> = {}
): RunningConnector {
  const log: string[] = []
  const write = (message: string) => void log.push(message)
  const connector = new Connector(
    loadConfig({
      DURABULL_URL: durabullUrl,
      DURABULL_CONNECTOR_TOKEN: token,
      REDIS_URL: redisUrl,
    }),
    { info: write, warn: write, error: write, debug: write },
    { retryBaseMs: 20, retryMaxMs: 100, refusedRetryMs: 100, peerRetryMs: 20, ...timings }
  )
  connector.start()
  return { connector, log }
}
