import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { MAX_FRAME_BYTES } from './protocol'
import { holdWrites, until } from './testing'
import { connectWebSocket, UpgradeRejectedError, type WebSocketConnection } from './websocket'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

interface Events {
  messages: Buffer[]
  closed: Promise<number>
}

function collect(socket: WebSocketConnection): Events {
  const messages: Buffer[] = []
  const closed = new Promise<number>((resolve) => {
    socket.start({
      message: (data) => messages.push(Buffer.from(data)),
      activity() {},
      drain() {},
      close: resolve,
    })
  })
  return { messages, closed }
}

/** A server that accepts the handshake and then writes exactly these bytes. */
async function rawServer(bytes: Buffer[], accept = true): Promise<URL> {
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    cleanup.push(() => socket.destroy())
    socket.once('data', async (request) => {
      const key = /Sec-WebSocket-Key: (\S+)/.exec(request.toString())?.[1]
      const hash = createHash('sha1')
        .update(`${accept ? key : 'wrong'}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64')
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`
      )
      for (const chunk of bytes) {
        socket.write(chunk)
        await Bun.sleep(5)
      }
    })
  })
  cleanup.push(() => server.close())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/x`)
}

describe('WebSocket client', () => {
  test('exchanges binary messages of every size with Bun, and answers pings', async () => {
    let pongs = 0
    const server = Bun.serve({
      port: 0,
      fetch: (request, self) =>
        request.headers.get('authorization') === 'Bearer t' && self.upgrade(request)
          ? undefined
          : new Response('no', { status: 400 }),
      websocket: {
        open: (socket) => void socket.ping('hi'),
        pong: () => {
          pongs += 1
        },
        message: (socket, message) => void socket.sendBinary(message as Buffer),
      },
    })
    cleanup.push(() => void server.stop(true))
    const socket = await connectWebSocket({
      url: new URL(`http://127.0.0.1:${server.port}/`),
      headers: { Authorization: 'Bearer t' },
    })
    const { messages, closed } = collect(socket)
    const sizes = [0, 1, 125, 126, 127, 5_000, 32_000, MAX_FRAME_BYTES]
    for (const size of sizes) socket.send(Buffer.alloc(size, size % 251))
    while (messages.length < sizes.length) await Bun.sleep(2)
    expect(messages.map(({ length }) => length)).toEqual(sizes)
    expect(messages.every((message, i) => message.every((b) => b === (sizes[i] ?? 0) % 251))).toBe(
      true
    )
    expect(pongs).toBe(1)
    socket.close(1000)
    expect(await closed).toBe(1000)
  })

  test('puts fragments and split packets together', async () => {
    const socket = await connectWebSocket({
      url: await rawServer([
        Buffer.from([0x02, 0x02, 0x61]),
        Buffer.from([0x62, 0x89, 0x00, 0x80]),
        Buffer.from([0x01, 0x63]),
      ]),
      headers: {},
    })
    const { messages } = collect(socket)
    while (messages.length === 0) await Bun.sleep(2)
    expect(messages[0]?.toString()).toBe('abc')
    socket.terminate()
  })

  const violations: Array<[string, number[]]> = [
    ['masked frame', [0x82, 0x81, 0, 0, 0, 0, 0]],
    ['reserved bits', [0xc2, 0x01, 0x61]],
    ['64-bit length', [0x82, 0x7f, 0, 0, 0, 0, 0, 0, 0, 1]],
    ['too long', [0x82, 0x7e, 0xff, 0xff]],
    ['text', [0x81, 0x01, 0x61]],
    ['continuation of nothing', [0x80, 0x01, 0x61]],
    ['fragmented ping', [0x09, 0x00]],
    ['unknown opcode', [0x83, 0x00]],
  ]
  test.each(violations)('ends the connection on a %s', async (_name, bytes) => {
    const url = await rawServer([Buffer.from(bytes)])
    const { messages, closed } = collect(await connectWebSocket({ url, headers: {} }))
    expect(await closed).toBe(1002)
    expect(messages).toEqual([])
  })

  test('checks that the server really took part in the handshake', async () => {
    const url = await rawServer([], false)
    await expect(connectWebSocket({ url, headers: {} })).rejects.toThrow('did not accept')
  })

  test('reports why it was turned away, in printable characters', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json(
          { code: 'upgrade_required', message: 'Install\u001b[31m version 2' },
          { status: 426, headers: { 'Retry-After': '7' } }
        ),
    })
    cleanup.push(() => void server.stop(true))
    const url = new URL(`http://127.0.0.1:${server.port}/`)
    const error = await connectWebSocket({ url, headers: {} }).catch((reason) => reason)
    expect(error).toBeInstanceOf(UpgradeRejectedError)
    expect(error).toMatchObject({ status: 426, code: 'upgrade_required', retryAfterMs: 7_000 })
    expect(error.message).toBe('Install [31m version 2')
  })

  test('gives up on a server that never answers', async () => {
    const server = net.createServer((socket) => cleanup.push(() => socket.destroy()))
    cleanup.push(() => server.close())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/`)
    await expect(connectWebSocket({ url, headers: {}, timeoutMs: 100 })).rejects.toThrow(
      'Timed out'
    )
  })

  test('goes through an HTTP proxy with CONNECT', async () => {
    let asked = ''
    const proxy = net.createServer((socket) => {
      cleanup.push(() => socket.destroy())
      socket.once('data', (chunk) => {
        asked = chunk.toString()
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      })
    })
    cleanup.push(() => proxy.close())
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const { port } = proxy.address() as net.AddressInfo
    await expect(
      connectWebSocket({
        url: new URL('https://app.example.test/x'),
        proxy: new URL(`http://user:pw@127.0.0.1:${port}`),
        headers: { Authorization: 'Bearer secret' },
      })
    ).rejects.toThrow('407')
    expect(asked).toStartWith('CONNECT app.example.test:443 HTTP/1.1\r\n')
    expect(asked).toContain(`Basic ${btoa('user:pw')}`)
    // The token goes to Durabull only, inside TLS.
    expect(asked).not.toContain('secret')
  })
})

describe('a server that sends but does not read', () => {
  async function deafServer(flood: Buffer) {
    const server = net.createServer((socket) => {
      socket.on('error', () => {})
      cleanup.push(() => socket.destroy())
      socket.once('data', (request) => {
        const key = /Sec-WebSocket-Key: (\S+)/.exec(request.toString())?.[1]
        const hash = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64')
        socket.pause()
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`
        )
        socket.write(flood)
      })
    })
    cleanup.push(() => server.close())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return new URL(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/x`)
  }
  const plain = (socket: WebSocketConnection) =>
    (socket as unknown as { socket: net.Socket }).socket

  test('gets no answer to pings that it does not take', async () => {
    const ping = Buffer.concat([Buffer.from([0x89, 125]), Buffer.alloc(125)])
    const last = Buffer.from([0x82, 1, 7])
    const url = await deafServer(Buffer.concat([...Array(20_000).fill(ping), last]))
    const socket = await connectWebSocket({ url, headers: {} })
    cleanup.push(() => socket.terminate())
    holdWrites(plain(socket))
    const { messages } = collect(socket)
    await until(() => messages.length === 1, 'every ping was read')
    // All answers would be 2.6 MB.
    expect(plain(socket).writableLength).toBeGreaterThan(0)
    expect(plain(socket).writableLength).toBeLessThan(200_000)
  })

  test('loses the connection when too much is waiting for it', async () => {
    const socket = await connectWebSocket({ url: await deafServer(Buffer.alloc(0)), headers: {} })
    holdWrites(plain(socket))
    const { closed } = collect(socket)
    for (let i = 0; i < 600; i += 1) socket.send(Buffer.alloc(8 * 1024))
    expect(await closed).toBe(1006)
  })
})
