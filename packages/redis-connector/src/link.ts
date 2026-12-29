import type net from 'node:net'
import type { RedisTarget } from './config'
import type { Logger } from './log'
import {
  CloseReason,
  decodeFrame,
  encodeClose,
  encodeFrame,
  encodeWindow,
  type Frame,
  FrameType,
  MAX_PAYLOAD_BYTES,
  ProtocolError,
  STREAM_WINDOW_BYTES,
  WINDOW_UPDATE_BYTES,
} from './protocol'
import { openRedis, RedisOpenError } from './redis-target'
import type { WebSocketConnection } from './websocket'

/** Connections to Redis, including those that are being opened or closed. */
const MAX_REDIS_SOCKETS = 16
/** Durabull pings a quiet socket about every 56 seconds. */
const SILENCE_LIMIT_MS = 90_000
const WATCHDOG_INTERVAL_MS = 15_000
const LINGER_MS = 1_000

interface Stream {
  id: number
  socket: net.Socket | null
  /** Stops an attempt to connect. */
  opening: AbortController
  /** Bytes Durabull still accepts. */
  credit: number
  /** Bytes from Durabull that have not been credited back. */
  outstanding: number
  /** Of those, bytes Redis has taken. */
  consumed: number
  /** Bytes for Redis while it is slow, joined so that many small pieces do not cost a buffer each. */
  waiting: Buffer | null
  waitingBytes: number
  /** Read from Redis, waiting for credit. At most one read. */
  backlog: Buffer | null
  ended: boolean
}

export interface LinkEvents {
  welcome(instance: string): void
  peers(instances: string[]): void
  drain(): void
  close(code: number): void
}

/** One WebSocket to one Durabull instance, and the Redis connections it carries. */
export class Link {
  private readonly streams = new Map<number, Stream>()
  private lastActivity = Date.now()
  private readonly watchdog: ReturnType<typeof setInterval>
  private redisDownLogged = false
  private redisSockets = 0

  constructor(
    private readonly socket: WebSocketConnection,
    private readonly target: RedisTarget,
    private readonly log: Logger,
    private readonly events: LinkEvents,
    silenceLimitMs = SILENCE_LIMIT_MS
  ) {
    this.watchdog = setInterval(
      () => {
        if (Date.now() - this.lastActivity <= silenceLimitMs) return
        this.log.warn('Durabull stopped answering. Reconnecting.')
        this.socket.terminate()
      },
      Math.min(WATCHDOG_INTERVAL_MS, silenceLimitMs)
    )
    socket.start({
      activity: () => {
        this.lastActivity = Date.now()
      },
      message: (data) => this.receive(data),
      drain: () => {
        for (const stream of this.streams.values()) this.pump(stream)
      },
      close: (code) => {
        clearInterval(this.watchdog)
        for (const { opening, socket } of this.streams.values()) {
          opening.abort()
          socket?.destroy()
        }
        this.streams.clear()
        events.close(code)
      },
    })
  }

  get openStreams(): number {
    return this.streams.size
  }

  close(): void {
    this.socket.close(1000)
  }

  private receive(data: Buffer): void {
    try {
      this.handle(decodeFrame(data))
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
      this.log.error(`Durabull sent something unexpected (${error.message}). Reconnecting.`)
      this.socket.close(1002)
    }
  }

  private handle(frame: Frame): void {
    switch (frame.type) {
      case FrameType.Open:
        this.open(frame.stream)
        return
      case FrameType.Data: {
        const stream = this.streams.get(frame.stream)
        if (!stream) return
        if (!stream.socket) throw new ProtocolError('Data before the stream was open')
        const bytes = frame.payload.length
        stream.outstanding += bytes
        if (stream.outstanding > STREAM_WINDOW_BYTES) throw new ProtocolError('Credit exceeded')
        this.toRedis(stream, stream.socket, frame.payload)
        return
      }
      case FrameType.Window: {
        const stream = this.streams.get(frame.stream)
        if (!stream) return
        stream.credit += frame.payload.readUInt32BE(0)
        if (stream.credit > STREAM_WINDOW_BYTES) throw new ProtocolError('Too much credit')
        this.pump(stream)
        return
      }
      case FrameType.Close: {
        const stream = this.streams.get(frame.stream)
        if (!stream) return
        this.streams.delete(stream.id)
        const { opening, socket } = stream
        opening.abort()
        if (!socket) return
        if (stream.waiting) socket.write(stream.waiting.subarray(0, stream.waitingBytes))
        stream.waiting = null
        socket.end()
        const timer = setTimeout(() => socket.destroy(), LINGER_MS)
        timer.unref?.()
        socket.once('close', () => clearTimeout(timer))
        return
      }
      case FrameType.Welcome:
        this.events.welcome(readInstance(frame.payload))
        return
      case FrameType.Peers:
        this.events.peers(readInstances(frame.payload))
        return
      case FrameType.Drain:
        this.events.drain()
        return
      default:
        throw new ProtocolError('Frame in the wrong direction')
    }
  }

  private open(id: number): void {
    if (this.streams.has(id)) throw new ProtocolError('Stream opened twice')
    if (this.redisSockets >= MAX_REDIS_SOCKETS) {
      this.socket.send(encodeClose(id, CloseReason.LimitReached))
      return
    }
    const stream: Stream = {
      id,
      socket: null,
      opening: new AbortController(),
      credit: STREAM_WINDOW_BYTES,
      outstanding: 0,
      consumed: 0,
      waiting: null,
      waitingBytes: 0,
      backlog: null,
      ended: false,
    }
    this.streams.set(id, stream)
    this.redisSockets += 1
    const closed = () => {
      this.redisSockets -= 1
    }
    openRedis(this.target, undefined, stream.opening.signal).then(
      (socket) => {
        if (socket.closed) closed()
        else socket.once('close', closed)
        if (this.streams.get(id) !== stream) {
          socket.destroy()
          return
        }
        if (this.redisDownLogged) this.log.info('Redis is reachable again.')
        this.redisDownLogged = false
        this.attach(stream, socket)
      },
      (error: unknown) => {
        closed()
        if (this.streams.get(id) !== stream) return
        const failure =
          error instanceof RedisOpenError
            ? error
            : new RedisOpenError(CloseReason.RedisUnreachable, 'unknown error')
        if (!this.redisDownLogged) this.log.error(`Cannot use Redis: ${failure.message}`)
        this.redisDownLogged = true
        this.end(stream, failure.reason)
      }
    )
  }

  private attach(stream: Stream, socket: net.Socket): void {
    stream.socket = socket
    this.log.debug(`Stream ${stream.id} open`)
    socket.on('data', (chunk) => {
      stream.backlog = stream.backlog ? Buffer.concat([stream.backlog, chunk]) : chunk
      this.pump(stream)
    })
    const ended = () => {
      stream.ended = true
      this.pump(stream)
    }
    socket.on('end', ended)
    socket.on('close', ended)
    this.socket.send(encodeFrame(FrameType.Opened, stream.id))
    if (socket.destroyed) ended()
    else socket.resume()
  }

  /** Sends what credit and the WebSocket allow, and stops reading from Redis for the rest. */
  private pump(stream: Stream): void {
    if (this.streams.get(stream.id) !== stream || !stream.socket) return
    while (stream.backlog && stream.credit > 0 && !this.socket.congested) {
      const size = Math.min(stream.backlog.length, stream.credit, MAX_PAYLOAD_BYTES)
      this.socket.send(encodeFrame(FrameType.Data, stream.id, stream.backlog.subarray(0, size)))
      stream.credit -= size
      stream.backlog = size < stream.backlog.length ? stream.backlog.subarray(size) : null
    }
    if (stream.backlog) stream.socket.pause()
    else if (stream.ended) this.end(stream, CloseReason.Normal)
    else stream.socket.resume()
  }

  private toRedis(stream: Stream, socket: net.Socket, bytes: Buffer): void {
    if (!socket.writableNeedDrain) {
      socket.write(bytes, () => this.credit(stream, bytes.length))
      return
    }
    // The window is the most there can be.
    if (!stream.waiting) {
      stream.waiting = Buffer.allocUnsafeSlow(STREAM_WINDOW_BYTES)
      socket.once('drain', () => {
        const { waiting, waitingBytes } = stream
        stream.waiting = null
        stream.waitingBytes = 0
        if (waiting) this.toRedis(stream, socket, waiting.subarray(0, waitingBytes))
      })
    }
    bytes.copy(stream.waiting, stream.waitingBytes)
    stream.waitingBytes += bytes.length
  }

  private credit(stream: Stream, bytes: number): void {
    if (this.streams.get(stream.id) !== stream) return
    stream.consumed += bytes
    if (stream.consumed < WINDOW_UPDATE_BYTES) return
    this.socket.send(encodeWindow(stream.id, stream.consumed))
    stream.outstanding -= stream.consumed
    stream.consumed = 0
  }

  private end(stream: Stream, reason: CloseReason): void {
    if (this.streams.get(stream.id) !== stream) return
    this.streams.delete(stream.id)
    stream.socket?.destroy()
    this.socket.send(encodeClose(stream.id, reason))
    this.log.debug(`Stream ${stream.id} closed`)
  }
}

const INSTANCE = /^[\w-]{1,64}$/
const MAX_PEERS = 8

function readJson(payload: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(payload.toString('utf8'))
    if (value && typeof value === 'object') return value as Record<string, unknown>
  } catch {
    // Falls through.
  }
  throw new ProtocolError('Malformed control frame')
}

function readInstance(payload: Buffer): string {
  const { instance } = readJson(payload)
  if (typeof instance !== 'string' || !INSTANCE.test(instance)) {
    throw new ProtocolError('Malformed control frame')
  }
  return instance
}

function readInstances(payload: Buffer): string[] {
  const { instances } = readJson(payload)
  if (
    !Array.isArray(instances) ||
    !instances.every((id): id is string => typeof id === 'string' && INSTANCE.test(id))
  ) {
    throw new ProtocolError('Malformed control frame')
  }
  return instances.slice(0, MAX_PEERS)
}
