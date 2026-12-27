import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import { MAX_FRAME_BYTES, ProtocolError } from './protocol'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const HANDSHAKE_TIMEOUT_MS = 15_000
const MAX_HANDSHAKE_BYTES = 16 * 1024
const MAX_ERROR_BODY_BYTES = 2 * 1024
/** Far above what waiting for `drain` lets through, so only a hostile server gets here. */
const MAX_UNSENT_BYTES = 4 * 1024 * 1024

export interface ConnectOptions {
  url: URL
  headers: Record<string, string>
  proxy?: URL
  timeoutMs?: number
}

export interface WebSocketHandlers {
  message(data: Buffer): void
  /** Any bytes at all, pings included: the connection is alive. */
  activity(): void
  drain(): void
  close(code: number): void
}

/** The server answered, but not with a WebSocket. */
export class UpgradeRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
    readonly retryAfterMs: number | null
  ) {
    super(message)
    this.name = 'UpgradeRejectedError'
  }
}

/**
 * WebSocket client (RFC 6455) for binary messages, without extensions. Written on plain sockets
 * because it needs real backpressure on Node 20 and Bun alike, and to have no dependencies.
 */
export class WebSocketConnection {
  private handlers: WebSocketHandlers | null = null
  private pending: Buffer
  private message: Buffer[] | null = null
  private messageBytes = 0
  private closeCode = 1006
  private closed = false
  private closeSent = false

  constructor(
    private readonly socket: net.Socket,
    rest: Buffer
  ) {
    this.pending = rest
  }

  /** Starts delivery. Nothing is lost between the handshake and this call. */
  start(handlers: WebSocketHandlers): void {
    this.handlers = handlers
    this.socket.on('data', (chunk) => {
      handlers.activity()
      this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
      this.parse()
    })
    this.socket.on('drain', () => handlers.drain())
    this.socket.on('error', () => this.finish())
    this.socket.on('end', () => this.finish())
    this.socket.on('close', () => this.finish())
    if (this.socket.destroyed) this.finish()
    else {
      this.parse()
      this.socket.resume()
    }
  }

  /** False when the caller should wait for `drain` before sending more. */
  send(data: Buffer): boolean {
    return this.writeFrame(0x2, data)
  }

  get congested(): boolean {
    return this.socket.writableNeedDrain
  }

  close(code: number): void {
    if (this.closed) return
    this.closeCode = code
    this.sendClose(code)
    this.finish()
  }

  /** For a peer that no longer answers. */
  terminate(): void {
    this.socket.destroy()
    this.finish()
  }

  private sendClose(code: number): void {
    if (this.closeSent) return
    this.closeSent = true
    const payload = Buffer.allocUnsafe(2)
    payload.writeUInt16BE(code)
    this.writeFrame(0x8, payload)
  }

  private finish(): void {
    if (this.closed) return
    this.closed = true
    this.pending = Buffer.alloc(0)
    this.message = null
    // Lets the close frame out, but does not wait for a peer that is gone.
    this.socket.end()
    const timer = setTimeout(() => this.socket.destroy(), 1_000)
    timer.unref?.()
    this.socket.once('close', () => clearTimeout(timer))
    this.handlers?.close(this.closeCode)
  }

  private writeFrame(opcode: number, payload: Buffer): boolean {
    if (this.socket.destroyed || !this.socket.writable) return false
    const extended = payload.length < 126 ? 0 : payload.length < 65_536 ? 2 : 8
    const header = 2 + extended + 4
    const frame = Buffer.allocUnsafe(header + payload.length)
    frame[0] = 0x80 | opcode
    if (extended === 0) frame[1] = 0x80 | payload.length
    else if (extended === 2) {
      frame[1] = 0x80 | 126
      frame.writeUInt16BE(payload.length, 2)
    } else {
      frame[1] = 0x80 | 127
      frame.writeBigUInt64BE(BigInt(payload.length), 2)
    }
    const mask = randomBytes(4)
    mask.copy(frame, header - 4)
    for (let i = 0; i < payload.length; i += 1) {
      frame[header + i] = (payload[i] as number) ^ (mask[i & 3] as number)
    }
    const accepted = this.socket.write(frame)
    if (this.socket.writableLength > MAX_UNSENT_BYTES) this.terminate()
    return accepted
  }

  private parse(): void {
    try {
      this.parseFrames()
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error
      this.close(1002)
    }
  }

  private parseFrames(): void {
    while (!this.closed && this.pending.length >= 2) {
      const first = this.pending[0] as number
      const second = this.pending[1] as number
      const opcode = first & 0x0f
      const final = (first & 0x80) !== 0
      // No extension was agreed on, and a server never masks.
      if (first & 0x70 || second & 0x80) throw violation()
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.pending.length < 4) return
        length = this.pending.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        throw violation()
      }
      if (length > MAX_FRAME_BYTES) throw violation()
      if (this.pending.length < offset + length) return
      const payload = this.pending.subarray(offset, offset + length)
      this.pending = this.pending.subarray(offset + length)

      if (opcode >= 0x8) {
        if (!final || length > 125) throw violation()
        // While data is waiting the server sees that the connection is alive without an answer.
        if (opcode === 0x9) {
          if (!this.congested) this.writeFrame(0xa, payload)
        } else if (opcode === 0x8) {
          this.closeCode = length >= 2 ? payload.readUInt16BE(0) : 1005
          this.sendClose(length >= 2 ? this.closeCode : 1000)
          this.finish()
        } else if (opcode !== 0xa) throw violation()
        continue
      }
      if (opcode === 0x2) {
        if (this.message) throw violation()
        if (final) {
          this.handlers?.message(payload)
          continue
        }
        this.message = [payload]
        this.messageBytes = length
      } else if (opcode === 0x0 && this.message) {
        this.messageBytes += length
        if (this.messageBytes > MAX_FRAME_BYTES || this.message.length > 64) throw violation()
        this.message.push(payload)
        if (final) {
          const whole = Buffer.concat(this.message)
          this.message = null
          this.handlers?.message(whole)
        }
      } else throw violation()
    }
  }
}

function violation(): ProtocolError {
  return new ProtocolError('Invalid WebSocket frame')
}

interface ResponseHead {
  status: number
  headers: Map<string, string>
  rest: Buffer
}

/** Reads one HTTP response head from a raw socket, leaving everything after it in `rest`. */
function readHead(socket: net.Socket): Promise<ResponseHead> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const done = (finish: () => void) => {
      socket.pause()
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
      finish()
    }
    const onError = (error: Error) => done(() => reject(error))
    const onClose = () => done(() => reject(new Error('The server closed the connection')))
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) {
        if (buffer.length > MAX_HANDSHAKE_BYTES) onError(new Error('Response headers too large'))
        return
      }
      const [statusLine = '', ...lines] = buffer.subarray(0, end).toString('latin1').split('\r\n')
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1])
      if (!status) return onError(new Error('Not an HTTP response'))
      const headers = new Map<string, string>()
      for (const line of lines) {
        const colon = line.indexOf(':')
        if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim())
      }
      done(() => resolve({ status, headers, rest: buffer.subarray(end + 4) }))
    }
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.resume()
  })
}

/** Reads what is there of an error body, bounded in size and time. */
function readBody(socket: net.Socket, rest: Buffer): Promise<string> {
  return new Promise((resolve) => {
    let body = rest
    const finish = () => {
      clearTimeout(timer)
      socket.destroy()
      resolve(body.subarray(0, MAX_ERROR_BODY_BYTES).toString('utf8'))
    }
    const timer = setTimeout(finish, 1_000)
    socket.on('data', (chunk: Buffer) => {
      body = Buffer.concat([body, chunk])
      if (body.length >= MAX_ERROR_BODY_BYTES || body.includes('}')) finish()
    })
    socket.on('error', finish)
    socket.on('close', finish)
    if (body.includes('}')) finish()
    else socket.resume()
  })
}

function connected(socket: net.Socket, event: 'connect' | 'secureConnect'): Promise<void> {
  return new Promise((resolve, reject) => {
    // Stays attached, so an error between two steps of the handshake is never uncaught.
    socket.on('error', reject)
    socket.once('close', () => reject(new Error('Connection closed')))
    socket.once(event, () => resolve())
  })
}

/** Server text is shown to a person in a terminal: printable characters only. */
function printable(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null
  return value.replace(/[^\x20-\x7e]/g, ' ').slice(0, limit) || null
}

function rejection(status: number, headers: Map<string, string>, body: string) {
  let code: string | null = null
  let message: string | null = null
  try {
    const start = body.indexOf('{')
    const parsed = JSON.parse(body.slice(start, body.lastIndexOf('}') + 1)) as Record<
      string,
      unknown
    >
    code = printable(parsed.code, 64)
    message = printable(parsed.message, 300)
  } catch {
    // A proxy's own error page. The status has to do.
  }
  const seconds = Number(headers.get('retry-after'))
  return new UpgradeRejectedError(
    status,
    code,
    message ?? `The server answered with HTTP ${status}`,
    seconds > 0 ? Math.min(seconds, 600) * 1000 : null
  )
}

export async function connectWebSocket(options: ConnectOptions): Promise<WebSocketConnection> {
  const { url, proxy } = options
  const secure = url.protocol === 'https:'
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port ? Number(url.port) : secure ? 443 : 80
  let current: net.Socket | undefined
  const track = (next: net.Socket): net.Socket => {
    current = next
    return next
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    current?.destroy()
  }, options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS)

  try {
    let tunnel: net.Socket | undefined
    if (proxy) {
      tunnel = track(
        net.connect({
          host: proxy.hostname.replace(/^\[|\]$/g, ''),
          port: proxy.port ? Number(proxy.port) : 80,
        })
      )
      await connected(tunnel, 'connect')
      const authorization = proxy.username
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
          ).toString('base64')}\r\n`
        : ''
      const authority = `${url.hostname}:${port}`
      tunnel.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization}\r\n`)
      const head = await readHead(tunnel)
      if (head.status !== 200) throw new Error(`The HTTP proxy answered with ${head.status}`)
    }
    const socket = track(
      secure
        ? tls.connect({
            ...(tunnel ? { socket: tunnel } : { host, port }),
            ...(net.isIP(host) ? {} : { servername: host }),
            ALPNProtocols: ['http/1.1'],
          })
        : net.connect({ host, port })
    )
    await connected(socket, secure ? 'secureConnect' : 'connect')
    socket.setNoDelay(true)

    const key = randomBytes(16).toString('base64')
    const headers = {
      Host: url.host,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...options.headers,
    }
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
    socket.write(`GET ${url.pathname} HTTP/1.1\r\n${lines.join('')}\r\n`)

    const head = await readHead(socket)
    if (head.status !== 101) {
      throw rejection(head.status, head.headers, await readBody(socket, head.rest))
    }
    const accept = createHash('sha1')
      .update(key + GUID)
      .digest('base64')
    if (head.headers.get('sec-websocket-accept') !== accept) {
      throw new Error('The server did not accept the WebSocket')
    }
    // Errors between here and start() must not be uncaught; start() sees `destroyed`.
    socket.on('error', () => {})
    return new WebSocketConnection(socket, head.rest)
  } catch (error) {
    current?.on('error', () => {})
    current?.destroy()
    if (timedOut) throw new Error('Timed out connecting to Durabull')
    throw error
  } finally {
    clearTimeout(timer)
  }
}
