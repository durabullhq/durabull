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
import { RespScanner, StreamAbortError } from './resp-scanner'

export type ConnectorProblem =
  | 'connector_offline'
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

/** Memory shared by all streams of the process. */
export class TunnelBudget {
  /** Commands in streams and frames in WebSockets. */
  unsent = 0
  held = 0
  readonly streams = new Set<TunnelStream>()
  readonly sockets = new Set<{ readonly queuedBytes: number; overloaded(): void }>()

  constructor(readonly limits: ConnectorLimits) {}

  /** The same for frames that a WebSocket cannot get rid of. */
  enforceUnsent(): void {
    while (this.unsent > this.limits.unsentTotal) {
      let largest: { readonly queuedBytes: number; overloaded(): void } | undefined
      for (const socket of this.sockets) {
        if (socket.queuedBytes > (largest?.queuedBytes ?? 0)) largest = socket
      }
      if (!largest) return
      largest.overloaded()
    }
  }

  /** Over the shared limit the largest user goes, not whoever came last. */
  enforceHeld(): void {
    while (this.held > this.limits.heldTotal) {
      let largest: TunnelStream | undefined
      for (const stream of this.streams) {
        if (!largest || stream.heldCost > largest.heldCost) largest = stream
      }
      if (!largest) return
      largest.destroy(new StreamAbortError('Too much reply data in progress'))
      this.streams.delete(largest)
    }
  }
}

export interface TunnelTransport {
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
  readonly remoteAddress = 'connector'
  readonly remotePort = 0

  private credit = STREAM_WINDOW_BYTES
  private received = 0
  private credited = 0
  private waiting: { chunk: Buffer; callback: (error?: Error | null) => void } | null = null
  private unsentBytes = 0
  private remoteClosed = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastProgress = Date.now()

  private readonly commands: RespScanner
  private readonly replies: RespScanner
  private heldBefore = 0
  private epochStart = 0
  private epochTarget = 0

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
    const { stallMs, openMs } = this.budget.limits
    const waitingFor = this.connecting ? openMs : this.outstanding > 0 ? stallMs : null
    if (waitingFor === null || now - this.lastProgress < waitingFor) return
    const message = 'Redis did not answer through the connector in time.'
    this.destroy(
      this.connecting
        ? new ConnectorError('connector_redis_unreachable', message)
        : new StreamAbortError(message)
    )
  }

  // --- Duplex ---

  override write(
    chunk: unknown,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ): boolean {
    const accepted =
      typeof encoding === 'function'
        ? super.write(chunk, encoding)
        : super.write(chunk, encoding ?? 'utf8', callback)
    this.trackUnsent()
    const { limits } = this.budget
    if (
      this.unsentBytes > limits.unsentPerStream ||
      (this.budget.unsent > limits.unsentTotal && this.unsentBytes > 0)
    ) {
      this.destroy(new StreamAbortError('The connector does not take data fast enough'))
    }
    return accepted
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    if (this.outstanding === 0) this.lastProgress = Date.now()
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
    if (this.heldCost > 0 && this.outstanding === 0) this.setHeld(this.readableLength)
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
    this.setTimeout(0)
    this.budget.streams.delete(this)
    this.budget.held -= this.heldCost
    this.heldCost = 0
    this.budget.unsent -= this.unsentBytes
    this.unsentBytes = 0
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
        callback()
      }
    }
    this.trackUnsent()
  }

  private trackUnsent(): void {
    if (this.destroyed) return
    const bytes = this.writableLength
    this.budget.unsent += bytes - this.unsentBytes
    this.unsentBytes = bytes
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
    }
    const idle = this.outstanding === 0
    if (idle) this.heldBefore = 0
    const replies = idle ? 0 : this.heldBefore + this.replies.totalCost - this.epochStart
    // A finished reply still takes memory until somebody reads it.
    const held = Math.max(replies, this.readableLength)
    this.setHeld(held)
    if (held > this.budget.limits.heldPerStream) {
      this.destroy(new StreamAbortError('Too much reply data in progress'))
    } else if (this.budget.held > this.budget.limits.heldTotal) {
      this.budget.enforceHeld()
    }
  }
}
