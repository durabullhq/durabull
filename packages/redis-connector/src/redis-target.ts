import net from 'node:net'
import tls from 'node:tls'
import type { RedisTarget } from './config'
import { CloseReason } from './protocol'

const OPEN_TIMEOUT_MS = 8_000
const MAX_REPLY_BYTES = 4 * 1024

export class RedisOpenError extends Error {
  constructor(
    readonly reason: CloseReason,
    message: string
  ) {
    super(message)
    this.name = 'RedisOpenError'
  }
}

function encodeCommand(...args: string[]): string {
  return `*${args.length}\r\n${args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('')}`
}

function describe(error: Error & { code?: string }): string {
  // The code names the cause. Messages can repeat the address, which is known here anyway.
  return error.code ?? error.message
}

/**
 * Connects to the configured Redis and logs in, so that Durabull never sees the credentials.
 * Resolves with a paused socket whose next byte belongs to the caller.
 */
export function openRedis(
  target: RedisTarget,
  timeoutMs = OPEN_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket: net.Socket = target.tls
      ? tls.connect({
          host: target.host,
          port: target.port,
          ...(net.isIP(target.host) ? {} : { servername: target.host }),
          ...(target.ca ? { ca: target.ca } : {}),
          rejectUnauthorized: target.rejectUnauthorized,
        })
      : net.connect({ host: target.host, port: target.port })

    const expected: Array<'auth' | 'select' | 'ping'> = []
    let buffer = Buffer.alloc(0)
    let settled = false

    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      finish()
    }
    const fail = (reason: CloseReason, message: string) =>
      settle(() => {
        socket.destroy()
        reject(new RedisOpenError(reason, message))
      })
    const timer = setTimeout(
      () => fail(CloseReason.RedisTimeout, `no answer within ${timeoutMs / 1000} seconds`),
      timeoutMs
    )

    signal?.addEventListener('abort', () => fail(CloseReason.Normal, 'no longer needed'))

    const onReply = (step: 'auth' | 'select' | 'ping', line: string): void => {
      if (!line.startsWith('-')) return
      const error = line.slice(1)
      // A password for a server without one is harmless; every client carries on.
      if (step === 'auth' && /no password is set|without any password configured/i.test(error)) {
        return
      }
      if (step === 'auth' || /^(NOAUTH|WRONGPASS)/.test(error)) {
        fail(CloseReason.RedisAuthFailed, 'Redis refused the user name or password')
      } else if (step === 'ping' && error.startsWith('NOPERM')) {
        // A locked-down user may not PING, but it is logged in.
      } else {
        const code = /^[A-Z]{2,20}/.exec(error)?.[0] ?? 'an error'
        fail(CloseReason.RedisRefused, `Redis answered ${step.toUpperCase()} with ${code}`)
      }
    }
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (!settled && expected.length > 0) {
        const end = buffer.indexOf('\r\n')
        if (end < 0) {
          if (buffer.length > MAX_REPLY_BYTES) fail(CloseReason.RedisRefused, 'not a Redis server')
          return
        }
        const line = buffer.subarray(0, end).toString('latin1')
        buffer = buffer.subarray(end + 2)
        if (!/^[+-]/.test(line)) return fail(CloseReason.RedisRefused, 'not a Redis server')
        onReply(expected.shift() as 'auth', line)
      }
      if (settled) return
      if (buffer.length > 0) return fail(CloseReason.RedisRefused, 'unexpected data')
      settle(() => {
        socket.pause()
        resolve(socket)
      })
    }

    // Stays attached for good, so a late error is never uncaught.
    socket.on('error', (error) => fail(CloseReason.RedisUnreachable, describe(error)))
    socket.on('close', () => fail(CloseReason.RedisUnreachable, 'Redis closed the connection'))
    socket.once(target.tls ? 'secureConnect' : 'connect', () => {
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 30_000)
      let commands = ''
      if (target.password) {
        expected.push('auth')
        commands += target.username
          ? encodeCommand('AUTH', target.username, target.password)
          : encodeCommand('AUTH', target.password)
      }
      if (target.database > 0) {
        expected.push('select')
        commands += encodeCommand('SELECT', String(target.database))
      }
      expected.push('ping')
      socket.on('data', onData)
      socket.write(commands + encodeCommand('PING'))
    })
  })
}
