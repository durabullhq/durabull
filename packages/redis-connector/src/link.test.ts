import { afterEach, expect, test } from 'bun:test'
import net from 'node:net'
import { parseRedisUrl } from './config'
import { Link } from './link'
import { CloseReason, decodeFrame, encodeClose, encodeFrame, FrameType } from './protocol'
import type { WebSocketConnection, WebSocketHandlers } from './websocket'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const run of cleanup.splice(0)) run()
})

/** A Redis that counts its connections, and a link whose other end is this test. */
async function setup(answers: boolean) {
  const sockets = new Set<net.Socket>()
  let most = 0
  const server = net.createServer((socket) => {
    sockets.add(socket)
    most = Math.max(most, sockets.size)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.on('data', () => answers && socket.write('+PONG\r\n'))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  let handlers: WebSocketHandlers | undefined
  const sent: Array<ReturnType<typeof decodeFrame>> = []
  const socket = {
    congested: false,
    start: (given: WebSocketHandlers) => {
      handlers = given
    },
    send: (data: Buffer) => sent.push(decodeFrame(data)),
    close: (code: number) => handlers?.close(code),
    terminate() {},
  } as unknown as WebSocketConnection
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const { port } = server.address() as net.AddressInfo
  const link = new Link(socket, parseRedisUrl(`redis://127.0.0.1:${port}`), quiet, {
    welcome() {},
    peers() {},
    drain() {},
    close() {},
  })
  cleanup.push(() => link.close())
  return {
    link,
    sockets,
    sent,
    most: () => most,
    receive: (frame: Buffer) => handlers?.message(frame),
  }
}

test.each([
  ['before Redis answered', false],
  ['after Redis answered', true],
])('streams opened and closed quickly, %s, stay within the limit', async (_name, answers) => {
  const { sockets, sent, most, receive } = await setup(answers)
  for (let round = 0; round < 30; round += 1) {
    const ids = Array.from({ length: 50 }, (_, index) => round * 50 + index + 1)
    for (const stream of ids) receive(encodeFrame(FrameType.Open, stream))
    if (answers) await Bun.sleep(5)
    for (const stream of ids) receive(encodeClose(stream, CloseReason.Normal))
  }
  await Bun.sleep(50)
  // Connections that are half closed on one side are still seen by Redis for a moment.
  expect(most()).toBeLessThanOrEqual(32)
  expect(
    sent.some(
      ({ type, payload }) => type === FrameType.Close && payload[0] === CloseReason.LimitReached
    )
  ).toBe(true)

  // The room comes back.
  const deadline = Date.now() + 3_000
  while (sockets.size > 0 && Date.now() < deadline) await Bun.sleep(20)
  expect(sockets.size).toBe(0)
  await Bun.sleep(20)
  if (!answers) return
  sent.length = 0
  receive(encodeFrame(FrameType.Open, 9_999))
  await Bun.sleep(50)
  expect(sent.map(({ type }) => type)).toEqual([FrameType.Opened])
})

test('losing Durabull also ends connections that are being opened', async () => {
  const { link, sockets, receive } = await setup(false)
  for (let id = 1; id <= 5; id += 1) receive(encodeFrame(FrameType.Open, id))
  await Bun.sleep(50)
  expect(sockets.size).toBe(5)
  link.close()
  const deadline = Date.now() + 2_000
  while (sockets.size > 0 && Date.now() < deadline) await Bun.sleep(20)
  expect(sockets.size).toBe(0)
})

test('many small pieces for a slow Redis arrive whole and in order', async () => {
  const { sockets, sent, receive } = await setup(true)
  receive(encodeFrame(FrameType.Open, 1))
  await Bun.sleep(50)
  const [redis] = sockets
  if (!redis) throw new Error('not connected')
  redis.removeAllListeners('data')
  redis.pause()
  let expected = ''
  // More than the system takes, given out again only as far as Redis took it.
  let credit = 262_144
  let at = 0
  const send = () => {
    for (const { type, payload } of sent.splice(0)) {
      if (type === FrameType.Window) credit += payload.readUInt32BE(0)
    }
    for (; credit >= 100 && at < 40_000; at += 1) {
      const piece = String(at).padEnd(100, '.')
      expected += piece
      credit -= 100
      receive(encodeFrame(FrameType.Data, 1, Buffer.from(piece)))
    }
  }
  for (let i = 0; i < 20; i += 1) {
    send()
    await Bun.sleep(5)
  }
  expect(at).toBeLessThan(40_000)
  let received = ''
  redis.on('data', (chunk) => {
    received += chunk.toString('latin1')
  })
  redis.resume()
  const deadline = Date.now() + 5_000
  while (received.length < 4_000_000 && Date.now() < deadline) {
    send()
    await Bun.sleep(2)
  }
  expect(received.length).toBe(4_000_000)
  expect(received === expected).toBe(true)
})
