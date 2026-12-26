import { Duplex } from 'node:stream'
import {
  CloseReason,
  encodeClose,
  encodeFrame,
  encodeWindow,
  FrameType,
  MAX_PAYLOAD_BYTES,
  ProtocolError,
  STREAM_WINDOW_BYTES,
  WINDOW_UPDATE_BYTES,
} from '@durabull/redis-connector/protocol'
import type { ConnectorLimits } from './limits'
import { MIN_CHUNK_COST, RespScanner, StreamAbortError } from './resp-scanner'

export type ConnectorProblem =
  | 'connector_offline'
  | 'connector_busy'
  | 'connector_redis_unreachable'
  | 'connector_redis_auth'

/** The texts are ours, so they are safe to log and to show. */
export class ConnectorError extends Error {
  constructor(
    readonly problem: ConnectorProblem,
    message: string
  ) {
    super(message)
    this.name = 'ConnectorError'
  }
}

export function offlineError(): ConnectorError {
  return new ConnectorError('connector_offline', 'The private Redis connector is offline.')
}

export function busyError(): ConnectorError {
  return new ConnectorError(
    'connector_busy',
    'The connector is online, but all of its Redis connections are in use. Try again in a moment.'
  )
}

function closeError(reason: number, connecting: boolean): Error | undefined {
  switch (reason) {
    case CloseReason.RedisAuthFailed:
      return new ConnectorError(
        'connector_redis_auth',
        'The connector is online, but Redis authentication failed. Check its REDIS_URL.'
      )
    case CloseReason.LimitReached:
      return new ConnectorError(
        'connector_redis_unreachable',
        'The connector has too many open Redis connections.'
      )
    case CloseReason.Normal:
      if (!connecting) return undefined
      break
  }
  return new ConnectorError(
    'connector_redis_unreachable',
    'The connector is online, but cannot reach Redis. Check its REDIS_URL and log.'
  )
}

interface BudgetUser {
  /** The organization. */
  readonly owner: string
  readonly unsentCost: number
  overloaded(): void
}

/**
 * Who has to go when a shared limit is reached: the largest user of the organization that uses the
 * most, so that one organization with many small users cannot push out another.
 */
function heaviest<T extends BudgetUser>(users: Iterable<T>, cost: (user: T) => number): T | null {
  const owners = new Map<string, { total: number; largest: T }>()
  for (const user of users) {
    const own = cost(user)
    if (own <= 0) continue
    const owner = owners.get(user.owner)
    if (!owner) owners.set(user.owner, { total: own, largest: user })
    else {
      owner.total += own
      if (own > cost(owner.largest)) owner.largest = user
    }
  }
  let most: { total: number; largest: T } | null = null
  for (const owner of owners.values()) if (!most || owner.total > most.total) most = owner
  return most?.largest ?? null
}

/** Memory shared by all streams of the process. */
export class TunnelBudget {
  /** Commands in streams and frames in WebSockets. */
  unsent = 0
  held = 0
  readonly streams = new Set<TunnelStream>()
  readonly sockets = new Set<BudgetUser>()

  constructor(readonly limits: ConnectorLimits) {}

  enforceUnsent(): void {
    while (this.unsent > this.limits.unsentTotal) {
      const user = heaviest([...this.streams, ...this.sockets], ({ unsentCost }) => unsentCost)
      if (!user) return
      user.overloaded()
    }
  }

  enforceHeld(): void {
    while (this.held > this.limits.heldTotal) {
      const stream = heaviest(this.streams, ({ heldCost }) => heldCost)
      if (!stream) return
      stream.destroy(new StreamAbortError('Too much reply data in progress'))
    }
  }
}

export interface TunnelTransport {
  readonly owner: string
  sendFrame(frame: Buffer): void
  /** The stream is gone and its id is free to forget. */
  released(stream: TunnelStream): void
}

/**
 * One Redis connection through a connector. Has what ioredis uses of a net.Socket. Requests and
 * replies only: a reply nobody asked for ends the stream.
 */
export class TunnelStream extends Duplex {
  connecting = true
  heldCost = 0
  unsentCost = 0
  /** It ended by itself with commands that Redis may have run, though nobody knows. */
  lostCommands = false
  readonly remoteAddress = 'connector'
  readonly remotePort = 0

  private credit = STREAM_WINDOW_BYTES
  private received = 0
  private credited = 0
  private waiting: { chunk: Buffer; callback: (error?: Error | null) => void } | null = null
  /** Writes that have not been sent completely. */
  private pendingWrites = 0
  private remoteClosed = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastProgress = Date.now()

  private readonly commands: RespScanner
  private readonly replies: RespScanner
  private heldBefore = 0
  private epochStart = 0
  private epochTarget = 0
  private epochAt = Date.now()
  /** Total cost of the replies when the reader last had taken everything. */
  private readUpTo = 0

  constructor(
    readonly id: number,
    private readonly transport: TunnelTransport,
    private readonly budget: TunnelBudget
  ) {
    super({ highWaterMark: 64 * 1024 })
    this.commands = new RespScanner(Number.POSITIVE_INFINITY)
    this.replies = new RespScanner(budget.limits.replyCost, () => {
      if (this.outstanding <= 0) throw new StreamAbortError('Redis sent a reply nobody asked for')
    })
    budget.streams.add(this)
    // ioredis removes its listener after the first error; a later one must not be uncaught.
    this.on('error', () => {})
  }

  get owner(): string {
    return this.transport.owner
  }

  private get outstanding(): number {
    return this.commands.completed - this.replies.completed
  }

  // --- What ioredis expects of a socket ---

  setNoDelay(): this {
    return this
  }

  setKeepAlive(): this {
    return this
  }

  setTimeout(ms: number, callback?: () => void): this {
    if (this.timer) clearTimeout(this.timer)
    this.timer = ms > 0 && callback ? setTimeout(callback, ms) : null
    return this
  }

  // --- Frames from the connector ---

  opened(): void {
    if (!this.connecting) throw new ProtocolError('Stream opened twice')
    this.connecting = false
    this.lastProgress = Date.now()
    this.emit('connect')
  }

  receive(payload: Buffer): void {
    if (this.connecting) throw new ProtocolError('Data before the stream was open')
    this.received += payload.length
    if (this.received - this.credited > STREAM_WINDOW_BYTES) {
      throw new ProtocolError('Credit exceeded')
    }
    this.lastProgress = Date.now()
    try {
      this.replies.push(payload)
    } catch (error) {
      if (!(error instanceof StreamAbortError)) throw error
      this.destroy(error)
      return
    }
    this.push(payload)
    this.trackHeld()
  }

  grant(bytes: number): void {
    this.credit += bytes
    if (this.credit > STREAM_WINDOW_BYTES) throw new ProtocolError('Too much credit')
    this.flush()
  }

  closedByConnector(reason: number): void {
    this.remoteClosed = true
    const error = closeError(reason, this.connecting)
    // Without an error ioredis reconnects and sends unanswered commands a second time.
    const unanswered = !this.connecting && this.outstanding > 0
    this.destroy(
      error ?? (unanswered ? new StreamAbortError('Redis closed the connection') : undefined)
    )
  }

  /** The socket underneath is gone. */
  lost(): void {
    this.remoteClosed = true
    this.destroy(offlineError())
  }

  /** Ends a stream whose Redis accepted a command and then said nothing. */
  checkStalled(now: number): void {
    const { stallMs, openMs, replyMs } = this.budget.limits
    if (this.outstanding > 0 && now - this.epochAt >= replyMs) {
      // A byte now and then is progress, but keeps everything before it in memory.
      this.destroy(new StreamAbortError('A reply took too long to arrive through the connector.'))
      return
    }
    const waitingFor = this.connecting ? openMs : this.outstanding > 0 ? stallMs : null
    if (waitingFor === null || now - this.lastProgress < waitingFor) return
    const message = 'Redis did not answer through the connector in time.'
    this.destroy(
      this.connecting
        ? new ConnectorError('connector_redis_unreachable', message)
        : new StreamAbortError(message)
    )
  }

  overloaded(): void {
    this.destroy(new StreamAbortError('The connector does not take data fast enough'))
  }

  // --- Duplex ---

  override write(
    chunk: unknown,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ): boolean {
    this.pendingWrites += 1
    const accepted =
      typeof encoding === 'function'
        ? super.write(chunk, encoding)
        : super.write(chunk, encoding ?? 'utf8', callback)
    this.trackUnsent()
    if (this.unsentCost > this.budget.limits.unsentPerStream) this.overloaded()
    this.budget.enforceUnsent()
    return accepted
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    if (this.outstanding === 0) {
      this.lastProgress = Date.now()
      this.epochAt = this.lastProgress
    }
    try {
      this.commands.push(chunk)
    } catch (error) {
      callback(error as Error)
      return
    }
    this.waiting = { chunk, callback }
    this.flush()
  }

  override read(size?: number): unknown {
    const chunk = super.read(size)
    if (this.readableLength === 0) {
      this.readUpTo = this.replies.totalCost
      if (this.heldCost > 0 && this.outstanding === 0) this.setHeld(0)
    }
    return chunk
  }

  override _read(): void {
    // The reader took everything that is no longer buffered here.
    const consumed = this.received - this.credited - this.readableLength
    if (consumed < WINDOW_UPDATE_BYTES || this.remoteClosed) return
    this.credited += consumed
    this.transport.sendFrame(encodeWindow(this.id, consumed))
  }

  override _final(callback: (error?: Error | null) => void): void {
    callback()
    // Everything was sent. Like a socket that was ended, but without waiting for the other side.
    this.destroy()
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.connecting = false
    // Before the first reply ioredis has sent only its own greeting, which it may repeat.
    this.lostCommands = !this.writableEnded && this.outstanding > 0 && this.replies.completed > 0
    this.setTimeout(0)
    this.budget.streams.delete(this)
    this.budget.held -= this.heldCost
    this.heldCost = 0
    this.budget.unsent -= this.unsentCost
    this.unsentCost = 0
    const { waiting } = this
    this.waiting = null
    if (!this.remoteClosed) this.transport.sendFrame(encodeClose(this.id, CloseReason.Normal))
    this.transport.released(this)
    callback(error)
    waiting?.callback(error ?? new Error('Stream closed'))
  }

  private flush(): void {
    while (this.waiting && this.credit > 0 && !this.destroyed) {
      const { chunk, callback } = this.waiting
      const size = Math.min(chunk.length, this.credit, MAX_PAYLOAD_BYTES)
      if (size > 0) {
        this.transport.sendFrame(encodeFrame(FrameType.Data, this.id, chunk.subarray(0, size)))
        this.credit -= size
      }
      if (size < chunk.length) {
        this.waiting = { chunk: chunk.subarray(size), callback }
      } else {
        this.waiting = null
        this.pendingWrites -= 1
        callback()
      }
    }
    this.trackUnsent()
  }

  private trackUnsent(): void {
    if (this.destroyed) return
    const cost = Math.max(this.writableLength, this.pendingWrites * MIN_CHUNK_COST)
    this.budget.unsent += cost - this.unsentCost
    this.unsentCost = cost
  }

  private setHeld(cost: number): void {
    if (this.destroyed) return
    this.budget.held += cost - this.heldCost
    this.heldCost = cost
  }

  /**
   * Replies ioredis may still hold: a pipeline keeps all of its replies until the last one. Counts
   * from the last moment by which every command of the previous period had been answered.
   */
  private trackHeld(): void {
    if (this.destroyed) return
    if (this.replies.completed >= this.epochTarget) {
      this.heldBefore = this.replies.totalCost - this.epochStart
      this.epochStart = this.replies.totalCost
      this.epochTarget = this.commands.completed
      this.epochAt = Date.now()
    }
    if (this.readableLength === 0) this.readUpTo = this.replies.totalCost
    const idle = this.outstanding === 0
    if (idle) this.heldBefore = 0
    const replies = idle ? 0 : this.heldBefore + this.replies.totalCost - this.epochStart
    // A finished reply still takes memory until somebody reads it.
    const held = Math.max(replies, this.replies.totalCost - this.readUpTo)
    this.setHeld(held)
    if (held > this.budget.limits.heldPerStream) {
      this.destroy(new StreamAbortError('Too much reply data in progress'))
    } else if (this.budget.held > this.budget.limits.heldTotal) {
      this.budget.enforceHeld()
    }
  }
}
