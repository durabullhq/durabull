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
  | 'connector_limit'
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

export function pausedError(): ConnectorError {
  return new ConnectorError(
    'connector_limit',
    'The private Redis connector is paused for a few seconds, because it carried too much data at once.'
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

interface Bucket {
  tokens: number
  at: number
}

function refill(
  bucket: Bucket,
  { capacity, refillPerSecond }: { capacity: number; refillPerSecond: number },
  now: number
): number {
  const added = (Math.max(0, now - bucket.at) / 1000) * refillPerSecond
  bucket.tokens = Math.min(capacity, bucket.tokens + added)
  bucket.at = now
  return bucket.tokens
}

/** Memory shared by all streams of the process. */
export class TunnelBudget {
  /** Commands in streams and frames in WebSockets. */
  unsent = 0
  held = 0
  readonly streams = new Set<TunnelStream>()
  readonly sockets = new Set<BudgetUser>()

  private readonly frames = new Map<string, Bucket>()
  private readonly paused = new Map<string, number>()

  /** What may be delivered now, by all together and by each organization in any case. */
  private readonly delivery: Bucket
  private readonly shares = new Map<string, Bucket>()
  private readonly waiting = new Set<TunnelStream>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(readonly limits: ConnectorLimits) {
    this.delivery = { tokens: limits.replyRate.capacity, at: Date.now() }
  }

  /**
   * Whether a stream may pass on its next piece. If not, it is called again. An organization that took
   * little lately need not wait for others that take a lot.
   */
  mayDeliver(stream: TunnelStream): boolean {
    const now = Date.now()
    if (refill(this.delivery, this.limits.replyRate, now) > 0) return true
    if (refill(this.share(stream.owner, now), this.limits.replyShare, now) > 0) return true
    this.waiting.add(stream)
    if (this.timer) return false
    this.timer = setTimeout(
      () => {
        this.timer = null
        for (const next of [...this.waiting]) {
          this.waiting.delete(next)
          next.deliverQueued()
        }
      },
      Math.max(5, (-this.delivery.tokens / this.limits.replyRate.refillPerSecond) * 1000)
    )
    return false
  }

  /** Can go below zero, and the next one waits for longer. */
  spendDelivery(owner: string, cost: number, now = Date.now()): void {
    this.delivery.tokens -= cost
    this.share(owner, now).tokens -= cost
  }

  private share(owner: string, now: number): Bucket {
    let share = this.shares.get(owner)
    if (!share) {
      share = { tokens: this.limits.replyShare.capacity, at: now }
      this.shares.set(owner, share)
    }
    return share
  }

  forget(stream: TunnelStream): void {
    this.streams.delete(stream)
    this.waiting.delete(stream)
  }

  /** Frames are counted for all sockets of an organization. False when it sent too many. */
  spendFrame(owner: string, now = Date.now()): boolean {
    const { frames } = this.limits
    const bucket = this.frames.get(owner) ?? { tokens: frames.capacity, at: now }
    this.frames.set(owner, bucket)
    if (refill(bucket, frames, now) < 1) return false
    bucket.tokens -= 1
    return true
  }

  /** A large frame, or one that completed an answer to a command, costs only an eighth. */
  refundFrame(owner: string): void {
    const bucket = this.frames.get(owner)
    if (bucket) bucket.tokens += 7 / 8
  }

  pause(owner: string): void {
    this.paused.set(owner, Date.now() + this.limits.pauseMs)
  }

  isPaused(owner: string): boolean {
    return (this.paused.get(owner) ?? 0) > Date.now()
  }

  /** Forgets organizations about which there is nothing to remember. */
  sweep(now: number): void {
    const { frames, replyShare } = this.limits
    for (const [owner, bucket] of this.frames) {
      if (refill(bucket, frames, now) >= frames.capacity) this.frames.delete(owner)
    }
    for (const [owner, bucket] of this.shares) {
      if (refill(bucket, replyShare, now) >= replyShare.capacity) this.shares.delete(owner)
    }
    for (const [owner, until] of this.paused) if (until <= now) this.paused.delete(owner)
  }

  enforceUnsent(): void {
    while (this.unsent > this.limits.unsentTotal) {
      const user = heaviest([...this.streams, ...this.sockets], ({ unsentCost }) => unsentCost)
      if (!user) return
      user.overloaded()
    }
  }

  /** One whose reply has been arriving for longest, if that is unusually long. */
  private slowest(now = Date.now()): TunnelStream | null {
    let slowest: TunnelStream | null = null
    let since = now - this.limits.slowReplyMs
    for (const stream of this.streams) {
      const at = stream.replyingSince
      if (at === null || at > since) continue
      since = at
      slowest = stream
    }
    return slowest
  }

  enforceHeld(): void {
    while (this.held > this.limits.heldTotal) {
      const stream = this.slowest() ?? heaviest(this.streams, ({ heldCost }) => heldCost)
      if (!stream) return
      stream.destroy(tooMuchData())
    }
  }
}

function tooMuchData(): StreamAbortError {
  return new StreamAbortError(
    'Redis sent too much data at once for the private Redis connector. Try fewer jobs per page.',
    true
  )
}

export interface TunnelTransport {
  readonly owner: string
  sendFrame(frame: Buffer): void
  /** The stream is gone and its id is free to forget. */
  released(stream: TunnelStream): void
}

/** Data is measured and passed on in pieces of this size: 4 KiB of tiny errors cost 1 MiB. */
const PIECE_BYTES = 4 * 1024

/**
 * One Redis connection through a connector. Has what ioredis uses of a net.Socket. Requests and
 * replies only: a reply nobody asked for ends the stream.
 */
export class TunnelStream extends Duplex {
  connecting = true
  heldCost = 0
  unsentCost = 0
  /** Why there must be no other stream in its place. */
  refusal: StreamAbortError | null = null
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
  /** Data that waits until the process may take more, at most one window. */
  private queue: Buffer[] = []
  private queuedBytes = 0
  private queuedCost = 0
  /** The connector closed the stream, but some of its data still waits. */
  private closing: number | null = null
  /** The beginning of a line or string whose end has not arrived. */
  private partial: Buffer | null = null
  private partialBytes = 0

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

  /** Before the first reply ioredis has sent only its own greeting, which it may repeat. */
  private get lostCommands(): boolean {
    return !this.writableEnded && this.outstanding > 0 && this.replies.completed > 0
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

  /** Since when a reply has been arriving, or null. */
  get replyingSince(): number | null {
    return this.outstanding > 0 && this.heldCost > 0 ? this.epochAt : null
  }

  /** True when the data completed an answer to a command at once. */
  receive(payload: Buffer): boolean {
    if (this.connecting) throw new ProtocolError('Data before the stream was open')
    if (this.closing !== null) throw new ProtocolError('Data after the stream was closed')
    this.received += payload.length
    if (this.received - this.credited > STREAM_WINDOW_BYTES) {
      throw new ProtocolError('Credit exceeded')
    }
    this.lastProgress = Date.now()
    const { completed } = this.replies
    for (let at = 0; at < payload.length; at += PIECE_BYTES) {
      const piece = payload.subarray(at, at + PIECE_BYTES)
      this.queue.push(piece)
      this.queuedBytes += piece.length
      this.queuedCost += Math.max(piece.length, MIN_CHUNK_COST)
    }
    this.deliverQueued()
    return this.replies.completed > completed
  }

  /**
   * Passes on as much as the process may take. A finished reply is garbage at once and no longer counts
   * as held, so without this a fast connector makes more of it than half a CPU collects.
   */
  deliverQueued(): void {
    let taken = 0
    while (taken < this.queue.length && !this.destroyed && this.budget.mayDeliver(this)) {
      const piece = this.queue[taken] as Buffer
      taken += 1
      this.queuedBytes -= piece.length
      this.queuedCost -= Math.max(piece.length, MIN_CHUNK_COST)
      this.lastProgress = Date.now()
      const cost = this.replies.totalCost
      try {
        this.replies.push(piece)
      } catch (error) {
        if (!(error instanceof StreamAbortError)) throw error
        this.destroy(error)
        return
      }
      this.budget.spendDelivery(this.owner, this.replies.totalCost - cost)
      this.deliver(piece)
      this.trackHeld()
    }
    if (this.destroyed) return
    this.queue.splice(0, taken)
    this.trackHeld()
    // The reader is not told about a part that waits here, so it cannot return the credit.
    if (this.readableFlowing) this.returnCredit()
    if (this.closing !== null && this.queue.length === 0) this.finishClosing(this.closing)
  }

  /**
   * Passes on whole lines and strings only. redis-parser joins a string that comes in pieces in one
   * pool for the process, three times its size, and any piece of it keeps all of the pool in memory.
   */
  private deliver(payload: Buffer): void {
    const { firstEnd, elementStart, elementSize, position } = this.replies
    const start = position - payload.length
    let rest = 0
    if (this.partial) {
      rest = firstEnd < 0 ? payload.length : firstEnd - start
      this.keep(payload.subarray(0, rest), firstEnd < 0 ? elementSize : 0)
      if (firstEnd < 0) return
      const whole = this.partial.subarray(0, this.partialBytes)
      this.partial = null
      this.partialBytes = 0
      this.push(whole)
    }
    const end = elementStart - start
    if (end > rest) this.push(payload.subarray(rest, end))
    if (end < payload.length) this.keep(payload.subarray(end), elementSize)
  }

  /** `size` is that of the whole string when it is known. Memory is only used once it is filled. */
  private keep(piece: Buffer, size: number): void {
    const needed = this.partialBytes + piece.length
    if (!this.partial || this.partial.length < Math.max(needed, size)) {
      const grown = Buffer.allocUnsafeSlow(Math.max(needed, size || needed * 2))
      this.partial?.copy(grown, 0, 0, this.partialBytes)
      this.partial = grown
    }
    piece.copy(this.partial, this.partialBytes)
    this.partialBytes = needed
  }

  grant(bytes: number): void {
    this.credit += bytes
    if (this.credit > STREAM_WINDOW_BYTES) throw new ProtocolError('Too much credit')
    this.flush()
  }

  closedByConnector(reason: number): void {
    this.remoteClosed = true
    if (this.queue.length > 0) this.closing = reason
    else this.finishClosing(reason)
  }

  private finishClosing(reason: number): void {
    const error = closeError(reason, this.connecting)
    // Without an error ioredis reconnects and sends unanswered commands a second time.
    this.destroy(
      error ?? (this.lostCommands ? new StreamAbortError('Redis closed the connection') : undefined)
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
      this.destroy(
        new StreamAbortError('A reply took too long to arrive through the connector.', true)
      )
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
    this.destroy(new StreamAbortError('The connector does not take data fast enough.', true))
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
    if (this.partial && this.readableFlowing) this.returnCredit()
    if (this.readableLength === 0) {
      this.readUpTo = this.replies.totalCost
      if (this.heldCost > 0 && this.outstanding === 0) this.setHeld(this.queuedCost)
    }
    return chunk
  }

  override _read(): void {
    this.returnCredit()
  }

  returnCredit(): void {
    // The reader took everything that is no longer buffered here, or waits for the rest of it.
    const consumed = this.received - this.credited - this.readableLength - this.queuedBytes
    if (consumed < WINDOW_UPDATE_BYTES || this.remoteClosed || this.destroyed) return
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
    const { lostCommands } = this
    this.partial = null
    this.queue = []
    if (error instanceof StreamAbortError) {
      this.refusal = error
      if (error.overLimit) this.budget.pause(this.owner)
    } else if (lostCommands) {
      this.refusal = new StreamAbortError('The connection ended before Redis replied.')
    }
    this.setTimeout(0)
    this.budget.forget(this)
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
        // Sending can end the stream, which has then already failed this write.
        if (this.destroyed) return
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
    const unread = Math.max(this.replies.totalCost - this.readUpTo, this.readableLength)
    const held = Math.max(replies, unread) + this.queuedCost
    this.setHeld(held)
    if (held > this.budget.limits.heldPerStream) {
      this.destroy(tooMuchData())
    } else if (this.budget.held > this.budget.limits.heldTotal) {
      this.budget.enforceHeld()
    }
  }
}
