import { afterEach, describe, expect, test } from 'bun:test'
import net from 'node:net'
import { parseRedisUrl } from './config'
import { CloseReason } from './protocol'
import { openRedis, RedisOpenError } from './redis-target'

let server: net.Server | undefined
const sockets = new Set<net.Socket>()

afterEach(() => {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  server?.close()
})

/** Answers the first bytes it gets with `reply`. */
async function redis(reply: string | null): Promise<{ url: string; seen: () => string }> {
  let seen = ''
  server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      const first = seen === ''
      seen += chunk.toString()
      if (first && reply !== null) socket.write(reply)
    })
  })
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as net.AddressInfo
  return { url: `127.0.0.1:${port}`, seen: () => seen }
}

async function reasonFor(url: string, timeoutMs = 2_000): Promise<number> {
  try {
    ;(await openRedis(parseRedisUrl(url), timeoutMs)).destroy()
  } catch (error) {
    if (error instanceof RedisOpenError) return error.reason
    throw error
  }
  return -1
}

describe('opening Redis', () => {
  test('logs in and selects the database here, not at Durabull', async () => {
    const { url, seen } = await redis('+OK\r\n+OK\r\n+PONG\r\n')
    expect(await reasonFor(`redis://bull:s3cret@${url}/2`)).toBe(-1)
    expect(seen()).toBe(
      '*3\r\n$4\r\nAUTH\r\n$4\r\nbull\r\n$6\r\ns3cret\r\n*2\r\n$6\r\nSELECT\r\n$1\r\n2\r\n*1\r\n$4\r\nPING\r\n'
    )
  })

  test.each([
    ['a wrong password', '-WRONGPASS invalid\r\n+PONG\r\n', CloseReason.RedisAuthFailed],
    [
      'a password nobody needs',
      '-ERR AUTH <password> called without any password configured\r\n+PONG\r\n',
      -1,
    ],
    ['a user who may not PING', '+OK\r\n-NOPERM no permissions\r\n', -1],
    ['a Redis that is loading', '+OK\r\n-LOADING dataset\r\n', CloseReason.RedisRefused],
    ['something that is not Redis', 'HTTP/1.1 400 Bad Request\r\n', CloseReason.RedisRefused],
    ['endless data without a line', 'x'.repeat(10_000), CloseReason.RedisRefused],
    ['more than was asked for', '+OK\r\n+PONG\r\n+EXTRA\r\n', CloseReason.RedisRefused],
    ['silence', null, CloseReason.RedisTimeout],
  ])('%s', async (_name, reply, reason) => {
    const { url } = await redis(reply)
    expect(await reasonFor(`redis://:pw@${url}`, 300)).toBe(reason)
  })

  test('a missing password is an authentication problem', async () => {
    const { url } = await redis('-NOAUTH Authentication required.\r\n')
    expect(await reasonFor(`redis://${url}`)).toBe(CloseReason.RedisAuthFailed)
  })

  test('nothing listening', async () => {
    const { url } = await redis(null)
    await new Promise((resolve) => server?.close(resolve))
    expect(await reasonFor(`redis://${url}`)).toBe(CloseReason.RedisUnreachable)
  })
})
