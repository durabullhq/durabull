import { afterEach, expect, test } from 'bun:test'
import net from 'node:net'
import { parseRedisUrl } from './config'
import { Link } from './link'
import {
  CloseReason,
  decodeFrame,
  encodeClose,
  encodeFrame,
  FrameType,
  STREAM_WINDOW_BYTES,
} from './protocol'
import { holdWrites, until } from './testing'
import type { WebSocketConnection, WebSocketHandlers } from './websocket'

const tick = () => new Promise((resolve) => setImmediate(resolve))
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
  const { link, sockets, sent, most, receive } = await setup(answers)
  for (let round = 0; round < 30; round += 1) {
    const ids = Array.from({ length: 50 }, (_, index) => round * 50 + index + 1)
    for (const stream of ids) receive(encodeFrame(FrameType.Open, stream))
    if (answers) await Bun.sleep(5)
    for (const stream of ids) receive(encodeClose(stream, CloseReason.Normal))
  }
  // Connections that are half closed on one side are still seen by Redis for a moment.
  expect(most()).toBeLessThanOrEqual(32)
  expect(
    sent.some(
      ({ type, payload }) => type === FrameType.Close && payload[0] === CloseReason.LimitReached
    )
  ).toBe(true)

  // The room comes back.
  const counted = link as unknown as { redisSockets: number }
  await until(() => sockets.size === 0 && counted.redisSockets === 0, 'all closed')
  if (!answers) return
  sent.length = 0
  receive(encodeFrame(FrameType.Open, 9_999))
  await until(() => sent.length > 0, 'answer to the next one')
  expect(sent.map(({ type }) => type)).toEqual([FrameType.Opened])
})

test('losing Durabull also ends connections that are being opened', async () => {
  const { link, sockets, receive } = await setup(false)
  for (let id = 1; id <= 5; id += 1) receive(encodeFrame(FrameType.Open, id))
  await until(() => sockets.size === 5, 'five connections')
  const started = Date.now()
  link.close()
  await until(() => sockets.size === 0, 'all closed')
  // Not by the timeout for Redis servers that do not answer.
  expect(Date.now() - started).toBeLessThan(7_000)
})

test('many small pieces for a slow Redis are held back, joined, whole and in order', async () => {
  const { link, sent, receive } = await setup(true)
  receive(encodeFrame(FrameType.Open, 1))
  await until(() => sent.some(({ type }) => type === FrameType.Opened), 'opened')
  const { streams } = link as unknown as { streams: Map<number, { socket: net.Socket }> }
  const socket = streams.get(1)?.socket
  if (!socket) throw new Error('not connected')
  const redis = holdWrites(socket)
  const pieces = 40_000
  let expected = ''
  let credit = STREAM_WINDOW_BYTES
  let at = 0
  /** Like Durabull, never more than was credited. */
  const send = () => {
    for (const { type, payload } of sent.splice(0)) {
      if (type === FrameType.Window) credit += payload.readUInt32BE(0)
    }
    for (; credit >= 100 && at < pieces; at += 1) {
      const piece = String(at).padEnd(100, '.')
      expected += piece
      credit -= 100
      receive(encodeFrame(FrameType.Data, 1, Buffer.from(piece)))
    }
  }

  // Redis takes nothing, so one window is all there will ever be.
  for (let i = 0; i < 20; i += 1) {
    send()
    await tick()
  }
  expect(at).toBe(Math.floor(STREAM_WINDOW_BYTES / 100))
  expect(sent).toEqual([])

  while (redis.take() || at < pieces) {
    await tick()
    send()
  }
  const received = Buffer.concat(redis.taken).toString('latin1')
  expect(received.length).toBe(pieces * 100)
  expect(received === expected).toBe(true)
  expect(redis.taken.length).toBeLessThan(pieces / 4)
})
