import { createHash, randomUUID } from 'node:crypto'
import { isIPv6 } from 'node:net'
import type { redisConnectorRepository } from '@durabull/dal'
import {
  CONNECT_PATH,
  HEADER_AGENT_VERSION,
  HEADER_HAVE,
  HEADER_PROTOCOL,
  PROTOCOL_VERSION,
  parseConnectorToken,
  SocketClose,
} from '@durabull/redis-connector/protocol'
import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import { TokenBucketStore } from '../middleware/token-bucket'
import type { ConnectorHub } from './hub'
import { ConnectorSession } from './session'
import { hashConnectorSecret, matchesConnectorHash } from './token'

const ADDRESS_BUDGET = { capacity: 30, refillPerSecond: 0.5 }
const TOKEN_BUDGET = { capacity: 10, refillPerSecond: 0.2 }
const MAX_CONCURRENT_LOGINS = 16
const TICK_MS = 5_000
const HEARTBEAT_TICKS = 6
const RECONCILE_TICKS = 12

export interface ConnectorSocketData {
  connectionId: string
  tokenHash: string
  organizationId: string
  version: string
  changes: number
  session: ConnectorSession | null
}

export interface ConnectorGatewayOptions {
  hub: ConnectorHub
  repository: typeof redisConnectorRepository
  /** False for an embedded database, which no other process can share. */
  shared: boolean
  /** The client's address, from headers only when a proxy is trusted to set them. */
  clientAddress: (request: Request) => string | null
  /** Whether the organization may use connectors at all. */
  isAllowed: (organizationId: string) => boolean
  isSuspended: (connectionId: string) => Promise<boolean>
  tickMs?: number
}

function refuse(status: number, code: string, message: string, retryAfter?: number): Response {
  return Response.json(
    { code, message },
    {
      status,
      headers: {
        'Cache-Control': 'no-store',
        ...(retryAfter ? { 'Retry-After': String(retryAfter) } : {}),
      },
    }
  )
}

function report(action: string, error: unknown): void {
  console.error(
    `[connector] ${action} failed:`,
    error instanceof Error ? error.message : 'unknown error'
  )
}

/**
 * What attempts are counted under. Anyone with IPv6 has a whole /64 of addresses, so that counts as one.
 * An IPv4 address counts by itself, also when it is written as IPv6.
 */
export function addressKey(address: string): string {
  const [ip = ''] = address.split('%')
  if (!isIPv6(ip)) return address
  // The URL parser writes every address in the same way, with two numbers for an IPv4 ending.
  const [head = '', tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::')
  const before = head ? head.split(':') : []
  const after = tail ? tail.split(':') : []
  const groups = [...before, ...Array(8 - before.length - after.length).fill('0'), ...after]
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const bytes = groups.slice(6).flatMap((group) => {
      const value = Number.parseInt(group, 16)
      return [value >> 8, value & 0xff]
    })
    return bytes.join('.')
  }
  return `${groups.slice(0, 4).join(':')}::/64`
}

/** Accepts connectors, and keeps their sockets in step with the database and other instances. */
export class ConnectorGateway {
  readonly instanceId = randomUUID()
  private readonly addresses = new TokenBucketStore()
  private readonly tokens = new TokenBucketStore()
  private logins = 0
  private draining = false
  private stopped = false
  private timer: ReturnType<typeof setInterval> | null = null
  private ticks = 0
  private ticking = false
  private revision = 0
  private peers: string[] = []

  constructor(private readonly options: ConnectorGatewayOptions) {}

  get hasConnections(): boolean {
    return this.options.hub.size > 0
  }

  static handles(request: Request): boolean {
    return new URL(request.url).pathname === CONNECT_PATH
  }

  async start(): Promise<void> {
    const { hub } = this.options
    hub.expectConnectors()
    hub.onAccessChange(() => {
      if (!this.options.shared) return
      void this.options.repository
        .announceChange(this.instanceId)
        .catch((error) => report('Announcing a change', error))
    })
    await this.heartbeat()
    this.timer = setInterval(() => void this.tick(), this.options.tickMs ?? TICK_MS)
    this.timer.unref?.()
  }

  /** `undefined` once the request became a WebSocket. */
  async upgrade(
    request: Request,
    server: Server<ConnectorSocketData>
  ): Promise<Response | undefined> {
    const { hub, repository } = this.options
    if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return refuse(426, 'websocket_required', 'This address is for the Durabull Redis connector.')
    }
    if (this.draining) return refuse(503, 'restarting', 'Durabull is restarting.', 1)

    const address =
      this.options.clientAddress(request) ?? server.requestIP(request)?.address ?? 'unknown'
    const byAddress = this.addresses.take(addressKey(address), ADDRESS_BUDGET)
    if (!byAddress.allowed) return tooMany(byAddress.retryAfter)

    if (request.headers.get(HEADER_PROTOCOL) !== String(PROTOCOL_VERSION)) {
      return refuse(
        426,
        'upgrade_required',
        'This connector version is not supported by this Durabull. Install the current version.'
      )
    }
    if (request.headers.get(HEADER_HAVE)?.split(',').includes(this.instanceId)) {
      return refuse(409, 'already_connected', 'Already connected to this instance.')
    }

    const raw = /^Bearer (\S{1,200})$/.exec(request.headers.get('authorization') ?? '')?.[1]
    const token = raw ? parseConnectorToken(raw) : null
    if (!raw || !token) return invalidToken()
    // Keyed by the whole token, so nobody without it can use up a connector's attempts.
    const byToken = this.tokens.take(
      createHash('sha256').update(raw).digest('base64url'),
      TOKEN_BUDGET
    )
    if (!byToken.allowed) return tooMany(byToken.retryAfter)
    if (this.logins >= MAX_CONCURRENT_LOGINS) {
      return refuse(503, 'busy', 'Durabull is busy. Trying again.', 2)
    }

    this.logins += 1
    try {
      const { changes } = hub
      const [access] = await repository.findAccess([token.connectionId])
      const hash = hashConnectorSecret(token.secret)
      if (!matchesConnectorHash(hash, access?.tokenHash) || !access) return invalidToken()
      if (!this.options.isAllowed(access.organizationId)) {
        return refuse(
          403,
          'not_available',
          'Private connections are not available for this organization.'
        )
      }
      if (!access.enabled) {
        return refuse(403, 'connection_disabled', 'This connection is disabled in Durabull.')
      }
      if (access.suspended && (await this.options.isSuspended(token.connectionId))) {
        return refuse(403, 'connection_suspended', 'This connection is paused by the plan’s limit.')
      }
      if (this.draining) return refuse(503, 'restarting', 'Durabull is restarting.', 1)
      // Only here is it known whose it is. Nobody gives way before the socket is really open.
      if (!hub.findRoom(token.connectionId, access.organizationId).room) {
        hub.refused.sockets += 1
        return refuse(
          503,
          'full',
          'Durabull has no room for more connectors right now. Trying again.',
          hub.isOnline(token.connectionId) ? 5 : 60
        )
      }

      const version = request.headers.get(HEADER_AGENT_VERSION) ?? ''
      const data: ConnectorSocketData = {
        connectionId: token.connectionId,
        tokenHash: hash,
        organizationId: access.organizationId,
        version: /^[\w.+-]{1,32}$/.test(version) ? version : 'unknown',
        changes,
        session: null,
      }
      return server.upgrade(request, { data })
        ? undefined
        : refuse(400, 'websocket_required', 'The WebSocket handshake is not valid.')
    } catch (error) {
      report('Login', error)
      return refuse(503, 'unavailable', 'Durabull cannot check the token right now.', 5)
    } finally {
      this.logins -= 1
    }
  }

  get websocket(): WebSocketHandler<ConnectorSocketData> {
    const { limits } = this.options.hub
    return {
      maxPayloadLength: limits.frameBytes,
      idleTimeout: limits.silenceSeconds,
      // Bun pings a quiet socket shortly before the timeout, so an idle one costs no timer here.
      sendPings: true,
      backpressureLimit: limits.unsentPerSocket,
      closeOnBackpressureLimit: true,
      perMessageDeflate: false,
      open: (socket) => this.opened(socket),
      message: (socket, message) => socket.data.session?.receive(message),
      ping: (socket) => socket.data.session?.receiveControl(),
      pong: (socket) => socket.data.session?.receiveControl(),
      drain: (socket) => socket.data.session?.trackQueued(),
      close: (socket) => {
        const { session } = socket.data
        if (!session) return
        session.handleClosed()
        this.options.hub.remove(session)
        if (!this.stopped) this.markSeen([session.connectionId])
      },
    }
  }

  private opened(socket: ServerWebSocket<ConnectorSocketData>): void {
    const { hub } = this.options
    const { connectionId, tokenHash, organizationId, version, changes } = socket.data
    // A token was replaced or a connection disabled while this one was logging in, maybe its own.
    // It comes back at once, and is then judged by what the database says after the change.
    if (this.draining || changes !== hub.changes) {
      socket.close(SocketClose.Restart)
      return
    }
    const session = new ConnectorSession(
      connectionId,
      tokenHash,
      version,
      socket,
      hub.budget,
      organizationId
    )
    socket.data.session = session
    if (!hub.add(session)) {
      session.close(SocketClose.Full)
      return
    }
    session.welcome(this.instanceId)
    if (this.peers.length > 0) session.announcePeers(this.peers)
    // The first frames may already have been too many for the socket.
    if (!session.isOpen) {
      hub.remove(session)
      return
    }
    this.markSeen([connectionId], version)
  }

  private markSeen(connectionIds: string[], version?: string): void {
    void this.options.repository
      .markSeen(connectionIds, version)
      .catch((error) => report('Saving the last contact', error))
  }

  private async heartbeat(): Promise<void> {
    if (!this.options.shared) return
    try {
      await this.options.repository.heartbeat(this.instanceId)
    } catch (error) {
      report('Heartbeat', error)
    }
  }

  /** Public for tests. One timer for everything, and no query without a reason. */
  async tick(): Promise<void> {
    const { hub } = this.options
    hub.sweep()
    if (this.ticking || this.stopped) return
    this.ticking = true
    this.ticks += 1
    try {
      if (this.ticks % RECONCILE_TICKS === 0) this.reportRefused()
      if (this.ticks % HEARTBEAT_TICKS === 0) await this.heartbeat()
      // A login that waits has to hear of changes too.
      if (hub.size === 0 && this.logins === 0) return
      const revision = await this.lookForInstances()
      if (this.stopped) return
      // A login in progress may have read the database before that change.
      if (revision !== this.revision) hub.changes += 1
      if (revision !== this.revision || this.ticks % RECONCILE_TICKS === 0) {
        // Remembered only after the check worked, so a failed one is repeated by the next tick.
        if (await this.reconcile(hub.connectionIds)) this.revision = revision
      }
      if (this.ticks % RECONCILE_TICKS === 0 && !this.stopped) {
        await this.options.repository.markSeen(hub.connectionIds)
      }
    } catch (error) {
      // Without the database nothing can be decided. Sockets stay and the next tick tries again.
      report('Check', error)
    } finally {
      this.ticking = false
    }
  }

  private reportRefused(): void {
    const { hub } = this.options
    const { sockets, streams } = hub.refused
    if (sockets + streams === 0) return
    hub.refused = { sockets: 0, streams: 0 }
    console.warn(
      `[connector] No room: refused ${sockets} connectors and ${streams} Redis connections since the last check. ` +
        `In use: ${hub.size} of ${hub.limits.sessions} and ${hub.budget.streams.size} of ${hub.limits.streams}.`
    )
  }

  /**
   * Tells connectors about other instances. Returns a counter that has grown when one of those
   * changed somebody's access.
   */
  private async lookForInstances(): Promise<number> {
    if (!this.options.shared) return this.revision
    const instances = await this.options.repository.listInstances(this.instanceId)
    const revision = instances.find(({ id }) => id === this.instanceId)?.revision ?? 0
    const peers = instances
      .map(({ id }) => id)
      .filter((id) => id !== this.instanceId)
      .sort()
    if (peers.join() !== this.peers.join()) {
      this.peers = peers
      for (const session of this.options.hub.all()) session.announcePeers(peers)
    }
    return revision
  }

  /** Ends sockets whose token or connection is no longer good, however that came about. */
  private async reconcile(connectionIds: string[]): Promise<boolean> {
    const { hub, repository } = this.options
    // One that logs in from here on was judged by newer rows than these.
    const sessions = hub.all()
    try {
      const rows = await repository.findAccess(connectionIds)
      const allowed = new Map(rows.map((row) => [row.connectionId, row]))
      const checked = new Set(connectionIds)
      for (const session of sessions) {
        if (!session.isOpen || !checked.has(session.connectionId)) continue
        const access = allowed.get(session.connectionId)
        const revoked = !access || access.tokenHash !== session.tokenHash
        const paused =
          !revoked &&
          (!access.enabled ||
            (access.suspended && (await this.options.isSuspended(session.connectionId))))
        if (!revoked && !paused) continue
        hub.remove(session)
        session.close(revoked ? SocketClose.TokenRevoked : SocketClose.ConnectionUnavailable)
      }
      return true
    } catch (error) {
      report('Checking access', error)
      return false
    }
  }

  /** SIGTERM: connectors look for the next release, while work in progress keeps its tunnel. */
  beginDrain(): void {
    if (this.draining) return
    this.draining = true
    for (const session of this.options.hub.all()) session.drain()
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.beginDrain()
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const { hub, repository } = this.options
    hub.onAccessChange(null)
    const { connectionIds } = hub
    for (const session of hub.all()) {
      hub.remove(session)
      session.close(SocketClose.Restart)
    }
    try {
      await repository.markSeen(connectionIds)
      if (this.options.shared) await repository.removeInstance(this.instanceId)
    } catch (error) {
      report('Signing off', error)
    }
  }
}

function invalidToken(): Response {
  return refuse(
    401,
    'invalid_token',
    'The connector token is not valid. It may have been replaced or revoked.'
  )
}

function tooMany(retryAfter: number): Response {
  return refuse(429, 'rate_limited', 'Too many connection attempts.', retryAfter)
}
