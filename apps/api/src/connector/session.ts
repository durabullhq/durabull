import {
  decodeFrame,
  encodeFrame,
  encodeJson,
  FrameType,
  ProtocolError,
  SocketClose,
} from '@durabull/redis-connector/protocol'
import { TokenBucketStore } from '../middleware/token-bucket'
import { type TunnelBudget, TunnelStream, type TunnelTransport } from './tunnel-stream'

/** The part of Bun's ServerWebSocket a session uses. */
export interface ConnectorSocket {
  /** Bytes sent, -1 when queued, 0 when dropped. */
  sendBinary(data: Uint8Array): number
  getBufferedAmount(): number
  close(code?: number, reason?: string): void
  terminate(): void
}

/** One authenticated socket of a connector. */
export class ConnectorSession implements TunnelTransport {
  readonly connectedAt = Date.now()
  private readonly streams = new Map<number, TunnelStream>()
  private readonly frames = new TokenBucketStore(1)
  private lastStream = 0
  private ended = false

  constructor(
    readonly connectionId: string,
    readonly tokenHash: string,
    readonly version: string,
    private readonly socket: ConnectorSocket,
    private readonly budget: TunnelBudget
  ) {}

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
    if (this.ended) return
    try {
      if (typeof message === 'string') throw new ProtocolError('Text message')
      if (!this.frames.take('', this.budget.limits.frames).allowed) {
        throw new ProtocolError('Too many frames')
      }
      this.handle(message)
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
    if (frame.stream > this.lastStream) throw new ProtocolError('Unknown stream')
    const stream = this.streams.get(frame.stream)
    // Sent before the connector heard that this side closed the stream.
    if (!stream) return
    if (frame.type === FrameType.Data) stream.receive(frame.payload)
    else if (frame.type === FrameType.Window) stream.grant(frame.payload.readUInt32BE(0))
    else if (frame.type === FrameType.Opened) stream.opened()
    else stream.closedByConnector(frame.payload[0] as number)
  }

  sendFrame(frame: Buffer): void {
    if (this.ended) return
    if (
      this.socket.sendBinary(frame) === 0 ||
      this.socket.getBufferedAmount() > this.budget.limits.unsentPerSocket
    ) {
      this.close(SocketClose.Overloaded)
    }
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
    for (const stream of [...this.streams.values()]) stream.lost()
    this.streams.clear()
  }
}
