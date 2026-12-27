import {
  decodeFrame,
  encodeFrame,
  encodeJson,
  FrameType,
  ProtocolError,
  SocketClose,
} from '@durabull/redis-connector/protocol'
import { type TunnelBudget, TunnelStream, type TunnelTransport } from './tunnel-stream'

/** Less than one TCP segment, so that a long reply over any network consists of such frames. */
const USEFUL_BYTES = 1024

/** The part of Bun's ServerWebSocket a session uses. */
export interface ConnectorSocket {
  /** Bytes sent, -1 when queued, 0 when dropped. */
  sendBinary(data: Uint8Array): number
  getBufferedAmount(): number
  ping(): number
  close(code?: number, reason?: string): void
  terminate(): void
}

/** One authenticated socket of a connector. */
export class ConnectorSession implements TunnelTransport {
  readonly connectedAt = Date.now()
  private readonly streams = new Map<number, TunnelStream>()
  private lastStream = 0
  private ended = false
  /** When a ping was sent that has not been answered. */
  private probedAt: number | null = null
  /** Bytes the WebSocket holds because the connector does not take them. */
  unsentCost = 0

  constructor(
    readonly connectionId: string,
    readonly tokenHash: string,
    readonly version: string,
    private readonly socket: ConnectorSocket,
    private readonly budget: TunnelBudget,
    /** The organization, which shares what it uses among its connections. */
    readonly owner: string
  ) {
    budget.sockets.add(this)
  }

  get openStreams(): number {
    return this.streams.size
  }

  get isOpen(): boolean {
    return !this.ended
  }

  get hasRoom(): boolean {
    return !this.ended && this.streams.size < this.budget.limits.streamsPerSession
  }

  openStream(): TunnelStream {
    this.lastStream += 1
    const stream = new TunnelStream(this.lastStream, this, this.budget)
    this.streams.set(stream.id, stream)
    this.sendFrame(encodeFrame(FrameType.Open, stream.id))
    return stream
  }

  receive(message: string | Buffer): void {
    this.guard(() => {
      if (typeof message === 'string') throw new ProtocolError('Text message')
      this.handle(message)
    })
  }

  /** A ping or pong. The WebSocket answers a ping by itself, and the answer may have to wait. */
  receiveControl(): void {
    this.guard(() => {
      this.trackQueued()
      this.budget.enforceUnsent()
    })
  }

  /**
   * Whether the connector has not answered a ping. The first call sends it. A connector that lost its
   * network comes back long before the silence of its old socket is noticed.
   */
  isDead(now: number): boolean {
    if (this.probedAt !== null) return now - this.probedAt >= this.budget.limits.probeMs
    this.probedAt = now
    this.socket.ping()
    return false
  }

  private guard(handle: () => void): void {
    if (this.ended) return
    // Whatever arrives shows that the other end is there.
    this.probedAt = null
    try {
      if (!this.budget.spendFrame(this.owner)) {
        throw new ProtocolError('Too many frames')
      }
      handle()
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
      console.warn(`[connector] ${this.connectionId} closed: ${error.message}`)
      this.close(SocketClose.ProtocolError)
    }
  }

  private handle(message: Buffer): void {
    const frame = decodeFrame(message)
    if (
      frame.type !== FrameType.Opened &&
      frame.type !== FrameType.Data &&
      frame.type !== FrameType.Window &&
      frame.type !== FrameType.Close
    ) {
      throw new ProtocolError('Frame in the wrong direction')
    }
    if (frame.type === FrameType.Data && frame.payload.length >= USEFUL_BYTES) {
      this.budget.refundFrame(this.owner)
    }
    if (frame.stream > this.lastStream) throw new ProtocolError('Unknown stream')
    const stream = this.streams.get(frame.stream)
    // Sent before the connector heard that this side closed the stream.
    if (!stream) return
    if (frame.type === FrameType.Data) {
      const answered = stream.receive(frame.payload)
      if (answered && frame.payload.length < USEFUL_BYTES) this.budget.refundFrame(this.owner)
    } else if (frame.type === FrameType.Window) stream.grant(frame.payload.readUInt32BE(0))
    else if (frame.type === FrameType.Opened) stream.opened()
    else stream.closedByConnector(frame.payload[0] as number)
  }

  sendFrame(frame: Buffer): void {
    if (this.ended) return
    if (
      this.socket.sendBinary(frame) === 0 ||
      this.socket.getBufferedAmount() > this.budget.limits.unsentPerSocket
    ) {
      this.overloaded()
      return
    }
    this.trackQueued()
    this.budget.enforceUnsent()
  }

  /** The shared budget has to know about these bytes: streams stop counting what they hand over. */
  trackQueued(): void {
    const bytes = this.ended ? 0 : this.socket.getBufferedAmount()
    this.budget.unsent += bytes - this.unsentCost
    this.unsentCost = bytes
  }

  /** Not a normal close, which would wait for the queue that cannot be sent. */
  overloaded(): void {
    if (this.ended) return
    this.handleClosed()
    this.socket.terminate()
  }

  released(stream: TunnelStream): void {
    this.streams.delete(stream.id)
  }

  welcome(instance: string): void {
    this.sendFrame(encodeJson(FrameType.Welcome, { instance }))
  }

  announcePeers(instances: string[]): void {
    this.sendFrame(encodeJson(FrameType.Peers, { instances }))
  }

  drain(): void {
    this.sendFrame(encodeFrame(FrameType.Drain, 0))
  }

  checkStalled(now: number): void {
    for (const stream of [...this.streams.values()]) stream.checkStalled(now)
  }

  /** Ends the socket and every stream now, without waiting for the connector. */
  close(code: number): void {
    if (this.ended) return
    this.handleClosed()
    this.socket.close(code)
  }

  /** The socket ended. Safe to call twice. */
  handleClosed(): void {
    if (this.ended) return
    this.ended = true
    this.trackQueued()
    this.budget.sockets.delete(this)
    for (const stream of [...this.streams.values()]) stream.lost()
    this.streams.clear()
  }
}
