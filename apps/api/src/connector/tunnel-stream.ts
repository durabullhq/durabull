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
import {
  LINE_LIMIT,
  LOST_REPLY,
  MIN_CHUNK_COST,
  RespScanner,
  StreamAbortError,
} from './resp-scanner'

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

export function fullError(): ConnectorError {
  return new ConnectorError(
    'connector_busy',
    'Durabull has no room for another connection through a private Redis connector right now. Try again in a moment.'
  )
}

function gaveWay(): ConnectorError {
  return new ConnectorError(
    'connector_busy',
    'A connection through the private Redis connector was closed to make room for another one. Try again.'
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

/**
 * Whose place a newcomer may take when a limit for the process is reached: that of the organizations with
 * the most, as long as they still have more than the newcomer's afterwards. So nobody with few loses
 * anything to somebody with more, and two that have the same do not push each other out in turn.
 */
export function fairShare(users: Iterable<{ owner: string }>, newcomer: string, kept: number) {
  const counts = new Map<string, number>()
  for (const { owner } of users) counts.set(owner, (counts.get(owner) ?? 0) + 1)
  const own = counts.get(newcomer) ?? 0
  const most = Math.max(0, ...counts.values())
  const givesWay = most > Math.max(kept, own + 1)
  const count = (user: { owner: string }) => counts.get(user.owner) ?? 0
  return {
    mayTakeFrom: (user: { owner: string }) => givesWay && count(user) === most,
    hasAtLeastAsMany: (user: { owner: string }) => count(user) >= own,
  }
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
  /** Commands without a reply, and frames in WebSockets. */
  unsent = 0
  held = 0
  readonly streams = new Set<TunnelStream>()
  readonly sockets = new Set<BudgetUser>()

  private readonly frames = new Map<string, Bucket>()
  private readonly paused = new Map<string, number>()

  /** What may be delivered now, by all together, and who waits for it. */
  private readonly delivery: Bucket
  private readonly paced = new Set<TunnelStream>()
  private paceTimer: ReturnType<typeof setTimeout> | null = null
  private serving: TunnelStream | null = null

  /**
   * What streams hold beyond alwaysHeld, by organization and in total, without the stream whose turn it
   * is. A stream that waits can so never keep a small reply waiting, whoever it belongs to.
   */
  private readonly heldBy = new Map<string, number>()
  private heldWithoutTurn = 0
  private turn: TunnelStream | null = null
  /** Streams that need a turn, and since when. */
  private readonly queued = new Map<TunnelStream, number>()
  private turnTimer: ReturnType<typeof setTimeout> | null = null

  /** When each organization was last served, to serve the others first. */
  private readonly servedAt = new Map<string, number>()
  private readonly turnAt = new Map<string, number>()
  /** Until when one goes last, because it wasted a turn or a stream. */
  private readonly lastUntil = new Map<string, number>()

  private garbage = 0
  private collecting = false
  /** On a clock that is never set back. */
  private collectedAt = Number.NEGATIVE_INFINITY

  constructor(
    readonly limits: ConnectorLimits,
    private readonly collect: () => void = () => Bun.gc(true)
  ) {
    this.delivery = { tokens: limits.replyRate.capacity, at: Date.now() }
  }

  /** Closes a stream if there is no place for one more. False when nobody has to give way. */
  makeRoomForStream(owner: string): boolean {
    if (this.streams.size < this.limits.streams) return true
    const now = Date.now()
    if (this.isLast(owner, now)) return false
    const share = fairShare(this.streams, owner, this.limits.keptPerOrganization)
    // Who may go, in this order. Of these, the one that is over its time by the most.
    const rules: Array<(stream: TunnelStream) => boolean> = [
      (stream) => this.isLast(stream.owner, now),
      (stream) => share.mayTakeFrom(stream),
      (stream) => share.hasAtLeastAsMany(stream) && stream.overTime(now) >= 0,
    ]
    let victim: TunnelStream | undefined
    for (const mayGo of rules) {
      for (const stream of this.streams) {
        if (mayGo(stream) && (!victim || stream.overTime(now) > victim.overTime(now)))
          victim = stream
      }
      if (victim) break
    }
    if (!victim) return false
    if (victim.isSlow(now)) this.putLast(victim.owner, now)
    victim.destroy(gaveWay())
    return true
  }

  /** Whether an organization wasted a turn or a stream lately, so that all others go first. */
  private isLast(owner: string, now: number): boolean {
    return (this.lastUntil.get(owner) ?? 0) > now
  }

  private putLast(owner: string, now: number): void {
    this.lastUntil.set(owner, now + this.limits.turnWaitMs)
  }

  /** Whether a stream may pass on its next piece. If not, it is called again. */
  mayDeliver(stream: TunnelStream): boolean {
    if (!this.hasRoom(stream)) {
      if (!this.queued.has(stream)) this.queued.set(stream, Date.now())
      this.turnTimer ??= setTimeout(() => this.manageTurns(), TURN_CHECK_MS)
      return false
    }
    this.queued.delete(stream)
    const mine = this.serving === stream || this.paced.size === 0
    if (mine && refill(this.delivery, this.limits.replyRate, Date.now()) > 0) return true
    this.paced.add(stream)
    this.pace()
    return false
  }

  /** Can go below zero, and the next one waits for longer. */
  spendDelivery(cost: number): void {
    this.delivery.tokens -= cost
    this.discard(cost)
  }

  /** Memory that is garbage now or soon. */
  discard(bytes: number): void {
    this.garbage += bytes
    if (this.collecting || this.garbage < this.limits.collectAfter) return
    this.collecting = true
    // Not here, where the last pieces are still in use, and not often: everybody waits meanwhile.
    const wait = this.collectedAt + this.limits.collectEveryMs - performance.now()
    setTimeout(
      () => {
        this.collecting = false
        this.garbage = 0
        this.collect()
        this.collectedAt = performance.now()
      },
      Math.max(0, wait)
    )
  }

  /** Serves waiting streams, the organization served longest ago first. */
  private pace(): void {
    if (this.paceTimer || this.paced.size === 0) return
    const missing = PACE_SLICE - this.delivery.tokens
    this.paceTimer = setTimeout(
      () => {
        try {
          for (const stream of longestAgo(this.paced, (owner) => this.servedAt.get(owner))) {
            if (refill(this.delivery, this.limits.replyRate, Date.now()) <= 0) break
            if (!this.paced.delete(stream)) continue
            this.servedAt.set(stream.owner, Date.now())
            this.serving = stream
            stream.deliverQueued()
          }
        } finally {
          this.serving = null
          this.paceTimer = null
          this.pace()
        }
      },
      Math.max(5, (missing / this.limits.replyRate.refillPerSecond) * 1000)
    )
  }

  private hasRoom(stream: TunnelStream): boolean {
    if (this.turn === stream) return true
    const { alwaysHeld, heldWithoutTurn, heldWithoutTurnTotal } = this.limits
    if (stream.repliesCost < alwaysHeld) return true
    // The next piece was counted when the buffer for it was allocated.
    const received = stream.repliesCost - stream.spare
    if (stream.spare >= PIECE_BYTES && received < alwaysHeld + heldWithoutTurn) return true
    const own = this.heldBy.get(stream.owner) ?? 0
    return own < heldWithoutTurn && this.heldWithoutTurn < heldWithoutTurnTotal
  }

  /** The replies a stream holds have changed. What waits in its window is not among them. */
  trackReplies(stream: TunnelStream, before: number, after: number): void {
    const { alwaysHeld } = this.limits
    const change = Math.max(0, after - alwaysHeld) - Math.max(0, before - alwaysHeld)
    if (this.turn === stream || change === 0) return
    this.heldWithoutTurn += change
    const own = (this.heldBy.get(stream.owner) ?? 0) + change
    if (own > 0) this.heldBy.set(stream.owner, own)
    else this.heldBy.delete(stream.owner)
  }

  hasTurn(stream: TunnelStream): boolean {
    return this.turn === stream
  }

  /** Ends the turn of a stream, if it has it. */
  endTurn(stream: TunnelStream): void {
    if (this.turn !== stream) return
    this.turn = null
    this.turnAt.set(stream.owner, Date.now())
    this.trackReplies(stream, 0, stream.repliesCost)
    if (this.turnTimer) clearTimeout(this.turnTimer)
    this.turnTimer = setTimeout(() => this.manageTurns(), 0)
  }

  private manageTurns(): void {
    this.turnTimer = null
    try {
      this.giveTurns(Date.now())
    } finally {
      if (this.queued.size > 0) {
        this.turnTimer ??= setTimeout(() => this.manageTurns(), TURN_CHECK_MS)
      }
    }
  }

  private giveTurns(now: number): void {
    let longest = 0
    for (const [stream, since] of [...this.queued]) {
      if (now - since >= this.limits.turnWaitMs) stream.destroy(noTurn())
      else longest = Math.max(longest, now - since)
    }
    // One that others wait for has to keep going. One that waits itself is not to blame.
    if (longest >= this.limits.patienceMs) {
      const full = this.heldWithoutTurn >= this.limits.heldWithoutTurnTotal
      for (const stream of [...this.streams]) {
        if (stream !== this.turn && !(full && stream.repliesCost >= this.limits.alwaysHeld))
          continue
        if (!stream.isBehind(now)) continue
        stream.destroy(tooSlow())
        // Last in the line for a while, or a few that never finish would take most of the time.
        this.putLast(stream.owner, now)
      }
    }
    if (!this.turn) {
      const [next] = longestAgo(this.queued.keys(), (owner) =>
        this.isLast(owner, now) ? now : this.turnAt.get(owner)
      )
      if (next) {
        this.trackReplies(next, next.repliesCost, 0)
        this.turn = next
      }
    }
    for (const stream of [...this.queued.keys()]) {
      if (this.hasRoom(stream)) stream.deliverQueued()
    }
  }

  forget(stream: TunnelStream): void {
    this.endTurn(stream)
    this.trackReplies(stream, stream.repliesCost, 0)
    this.streams.delete(stream)
    this.paced.delete(stream)
    this.queued.delete(stream)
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
    const { frames, turnWaitMs } = this.limits
    for (const [owner, bucket] of this.frames) {
      if (refill(bucket, frames, now) >= frames.capacity) this.frames.delete(owner)
    }
    for (const served of [this.servedAt, this.turnAt]) {
      for (const [owner, at] of served) if (now - at > 2 * turnWaitMs) served.delete(owner)
    }
    for (const ends of [this.paused, this.lastUntil]) {
      for (const [owner, until] of ends) if (until <= now) ends.delete(owner)
    }
  }

  enforceUnsent(): void {
    while (this.unsent > this.limits.unsentTotal) {
      const user = heaviest([...this.streams, ...this.sockets], ({ unsentCost }) => unsentCost)
      if (!user) return
      user.overloaded()
    }
  }

  /**
   * The last resort, first for organizations that wasted a turn lately. A reply that has its turn
   * is not among them: it has a limit of its own.
   */
  enforceHeld(): void {
    const now = Date.now()
    const cost = (stream: TunnelStream) => (stream === this.turn ? 0 : stream.finalCost)
    while (this.held > this.limits.heldTotal) {
      const stream =
        heaviest(this.streams, (user) => (this.isLast(user.owner, now) ? cost(user) : 0)) ??
        heaviest(this.streams, cost)
      if (!stream) return
      stream.destroy(tooMuchData())
    }
  }
}

/** How often streams that wait for a turn are looked at. */
const TURN_CHECK_MS = 100

/** Cost for which a waiting stream is woken, so that it is worth it. */
const PACE_SLICE = 256 * 1024

function longestAgo(
  streams: Iterable<TunnelStream>,
  last: (owner: string) => number | undefined
): TunnelStream[] {
  return [...streams].sort((a, b) => (last(a.owner) ?? 0) - (last(b.owner) ?? 0))
}

function tooMuchData(): StreamAbortError {
  return new StreamAbortError(
    'Redis sent too much data at once for the private Redis connector. Try fewer jobs per page.',
    true
  )
}

function tooSlow(): StreamAbortError {
  return new StreamAbortError(
    'A large reply arrived too slowly through the private Redis connector while others were waiting. Try fewer jobs per page.',
    true
  )
}

function lostReply(): StreamAbortError {
  return new StreamAbortError(LOST_REPLY)
}

function noTurn(): StreamAbortError {
  return new StreamAbortError(
    'Many large pages are loading through private Redis connectors. Try again in a moment, or with fewer jobs per page.'
  )
}

export interface TunnelTransport {
  readonly owner: string
  sendFrame(frame: Buffer): void
  /** The stream is gone and its id is free to forget. */
  released(stream: TunnelStream): void
}

/** A command with a large job is also in the request, its text and what was read from it. */
const COMMAND_COPIES = 5

/** Data is measured and passed on in pieces of this size: 4 KiB of tiny errors cost 1 MiB. */
const PIECE_BYTES = 4 * 1024

/**
 * One Redis connection through a connector. Has what ioredis uses of a net.Socket. Requests and
 * replies only: a reply nobody asked for ends the stream.
 */
export class TunnelStream extends Duplex {
  connecting = true
  /** Replies ioredis may still hold, and with them what waits in the window. */
  repliesCost = 0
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
  private remoteClosed = false
  private timer: ReturnType<typeof setTimeout> | null = null
  lastProgress = Date.now()

  private readonly commands: RespScanner
  private readonly replies: RespScanner
  /**
   * Commands written in one turn of the event loop are one request, whose replies are needed together.
   * Here is by which command each request ends that is not answered yet, and how many bytes were
   * written until then.
   */
  private readonly requests: Array<{ commands: number; bytes: number }> = []
  /** Which writes begin a request. */
  private readonly requestStarts: number[] = []
  private writes = 0
  private sentWrites = 0
  /** Bytes of all commands that were written, that Redis can have, and that it answered. */
  private writtenBytes = 0
  private sentBytes = 0
  private answeredBytes = 0
  /** Writes that have not been sent completely. */
  private pendingWrites = 0
  private requestOpen = false
  /** Total cost of the replies when the current request began to be answered, and when that was. */
  private requestCost = 0
  private requestAt = Date.now()
  /** Total cost at the end of each reply that ended in the last piece, which can also begin the next. */
  private replyEnds: number[] = []
  /** Until when more of the reply has to arrive to be on time, see minBytesPerMs. */
  private dueAt = 0
  private blockedAt: number | null = null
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
    this.replies = new RespScanner(
      budget.limits.replyCost,
      () => {
        if (this.outstanding <= 0) throw new StreamAbortError('Redis sent a reply nobody asked for')
      },
      () => this.replyEnds.push(this.replies.totalCost)
    )
    budget.streams.add(this)
    // ioredis removes its listener after the first error; a later one must not be uncaught.
    this.on('error', () => {})
  }

  get owner(): string {
    return this.transport.owner
  }

  /** What is allocated for the rest of a string. It counts before it arrives. */
  get spare(): number {
    return this.partial ? this.partial.length - this.partialBytes : 0
  }

  /** To compare streams: data that waits, for which there is room in the buffer, does not count twice. */
  get finalCost(): number {
    return this.heldCost - Math.min(this.spare, this.queuedCost)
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

  /** Whether the reply arrives too slowly, and not because of this side. */
  isBehind(now: number): boolean {
    return this.queue.length === 0 && this.outstanding > 0 && now > this.dueAt
  }

  /**
   * For how long the stream could have given its place to another one. Without a command that begins soon,
   * with one only when the whole answer takes too long, however much of it arrives in the meantime.
   */
  overTime(now: number): number {
    const { idleMs, busyMs } = this.budget.limits
    if (this.connecting) return now - this.lastProgress - busyMs
    if (this.writtenBytes === this.answeredBytes) return now - this.lastProgress - idleMs
    return now - this.requestAt - busyMs
  }

  /** Whether a command takes too long, and not because of this side. */
  isSlow(now: number): boolean {
    const busy = this.connecting || this.writtenBytes > this.answeredBytes
    return busy && this.queue.length === 0 && this.overTime(now) >= 0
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
    const { minBytesPerMs, patienceMs } = this.budget.limits
    while (taken < this.queue.length && !this.destroyed) {
      if (!this.budget.mayDeliver(this)) {
        this.blockedAt ??= Date.now()
        break
      }
      if (this.blockedAt !== null) {
        this.dueAt += Date.now() - this.blockedAt
        this.blockedAt = null
      }
      const piece = this.queue[taken] as Buffer
      taken += 1
      this.queuedBytes -= piece.length
      this.queuedCost -= Math.max(piece.length, MIN_CHUNK_COST)
      this.lastProgress = Date.now()
      this.dueAt = Math.min(
        this.dueAt + piece.length / minBytesPerMs,
        this.lastProgress + patienceMs
      )
      const cost = this.replies.totalCost
      this.replyEnds = []
      try {
        this.replies.push(piece)
        this.budget.spendDelivery(this.replies.totalCost - cost)
        this.deliver(piece)
      } catch (error) {
        // Also what the reader throws. Often a timer runs this, which has to go on for everybody else.
        this.destroy(error instanceof Error ? error : new Error('The reader failed'))
        return
      }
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
      this.keep(payload.subarray(0, rest), firstEnd < 0 ? elementSize : this.partialBytes + rest)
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

  /**
   * `size` is that of the whole string, or 0 while it is unknown. It is only what the sender says, so the
   * buffer grows with what arrives: the engine counts all of it as used and collects garbage later.
   */
  private keep(piece: Buffer, size: number): void {
    const needed = this.partialBytes + piece.length
    if (!this.partial || this.partial.length < needed) {
      // Not past the next limit, so that it does not take room before it is needed.
      const { alwaysHeld, heldWithoutTurn } = this.budget.limits
      const limit = [alwaysHeld, alwaysHeld + heldWithoutTurn].find((bytes) => needed < bytes)
      const most = Math.min(size || LINE_LIMIT, limit ?? size)
      const grown = Buffer.allocUnsafeSlow(Math.max(needed, Math.min(most, needed * 4)))
      if (this.partial) {
        this.partial.copy(grown, 0, 0, this.partialBytes)
        // Garbage now, like a finished reply.
        this.budget.spendDelivery(this.partial.length)
      }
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
    this.destroy(error ?? (this.lostCommands ? lostReply() : undefined))
  }

  /** The socket underneath is gone. */
  lost(): void {
    this.remoteClosed = true
    this.destroy(offlineError())
  }

  /** Ends a stream whose Redis accepted a command and then said nothing. */
  checkStalled(now: number): void {
    const { stallMs, openMs, replyMs } = this.budget.limits
    if (this.outstanding > 0 && now - this.requestAt >= replyMs) {
      // A byte now and then is progress, but keeps everything before it in memory.
      this.destroy(
        new StreamAbortError('A reply took too long to arrive through the connector.', true)
      )
      return
    }
    // What waits in the window waits for this side.
    const waits = this.outstanding > 0 && this.queue.length === 0
    const waitingFor = this.connecting ? openMs : waits ? stallMs : null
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
    this.writtenBytes += Buffer.byteLength(chunk as string | Buffer)
    this.pendingWrites += 1
    if (!this.requestOpen) {
      this.requestOpen = true
      this.requestStarts.push(this.writes)
      setImmediate(() => {
        this.requestOpen = false
      })
    }
    this.writes += 1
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
      this.requestAt = this.lastProgress
    }
    try {
      this.commands.push(chunk)
    } catch (error) {
      callback(error as Error)
      return
    }
    const begins = this.requestStarts[0] === this.sentWrites
    if (begins) this.requestStarts.shift()
    this.sentWrites += 1
    this.sentBytes += chunk.length
    const request = { commands: this.commands.completed, bytes: this.sentBytes }
    if (begins || this.requests.length === 0) this.requests.push(request)
    else this.requests[this.requests.length - 1] = request
    this.waiting = { chunk, callback }
    this.flush()
  }

  override read(size?: number): unknown {
    const chunk = super.read(size)
    if (this.partial && this.readableFlowing) this.returnCredit()
    if (this.readableLength === 0) {
      this.readUpTo = this.replies.totalCost
      if (this.heldCost > 0 && this.outstanding === 0) this.setHeld(0)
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
    // What was passed on before is counted already.
    this.budget.discard(this.queuedCost + this.spare + this.unsentCost * COMMAND_COPIES)
    this.partial = null
    this.queue = []
    if (error instanceof StreamAbortError) {
      this.refusal = error
      if (error.overLimit) this.budget.pause(this.owner)
    } else if (lostCommands) {
      this.refusal = lostReply()
    }
    this.setTimeout(0)
    this.budget.forget(this)
    this.budget.held -= this.heldCost
    this.heldCost = 0
    this.repliesCost = 0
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

  /**
   * Commands count until they were sent and answered. A connector can answer one before it took all of it,
   * and then the rest still waits here. Both are the end of what was written, so the longer one counts.
   */
  private trackUnsent(): void {
    if (this.destroyed) return
    const cost = Math.max(
      this.writtenBytes - this.answeredBytes,
      this.writableLength,
      this.pendingWrites * MIN_CHUNK_COST
    )
    this.budget.unsent += cost - this.unsentCost
    this.unsentCost = cost
  }

  /** With the cost of the replies ioredis may still hold. */
  private setHeld(replies: number): void {
    if (this.destroyed) return
    const cost = replies + this.queuedCost
    this.budget.held += cost - this.heldCost
    this.heldCost = cost
    this.budget.trackReplies(this, this.repliesCost, replies)
    this.repliesCost = replies
  }

  /** ioredis keeps the replies of a pipeline, and BullMQ those of a page, until the last one. */
  private trackHeld(): void {
    if (this.destroyed) return
    const { heldPerStream, heldTotal, alwaysHeld, patienceMs } = this.budget.limits
    for (;;) {
      const [request] = this.requests
      if (!request || this.replies.completed < request.commands) break
      this.requests.shift()
      this.budget.discard((request.bytes - this.answeredBytes) * COMMAND_COPIES)
      this.answeredBytes = request.bytes
      this.trackUnsent()
      const endedBefore = this.replies.completed - this.replyEnds.length
      this.requestCost = this.replyEnds[request.commands - endedBefore - 1] ?? this.requestCost
      this.requestAt = Date.now()
      this.budget.endTurn(this)
    }
    if (this.readableLength === 0) this.readUpTo = this.replies.totalCost
    const replies = this.outstanding === 0 ? 0 : this.replies.totalCost - this.requestCost
    // A finished reply still takes memory until somebody reads it.
    const unread = Math.max(this.replies.totalCost - this.readUpTo, this.readableLength)
    const before = this.repliesCost
    this.setHeld(Math.max(replies, unread) + this.spare)
    // From here on its speed can matter to others.
    if (before < alwaysHeld && !this.budget.hasTurn(this)) {
      this.dueAt = Date.now() + patienceMs
    }
    if (this.heldCost > heldPerStream) this.destroy(tooMuchData())
    else if (this.budget.held > heldTotal) this.budget.enforceHeld()
  }
}
