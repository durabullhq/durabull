import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  CloseReason,
  decodeFrame,
  encodeClose,
  encodeFrame,
  encodeWindow,
  type Frame,
  FrameType,
  MAX_PAYLOAD_BYTES,
  SocketClose,
  STREAM_WINDOW_BYTES,
} from '@durabull/redis-connector/protocol'
import { CONNECTOR_LIMITS, type ConnectorLimits } from './limits'
import { ELEMENT_COST, ERROR_COST, MIN_CHUNK_COST } from './resp-scanner'
import { ConnectorSession } from './session'
import { until } from './testing'
import { TunnelBudget, type TunnelStream } from './tunnel-stream'

function setup(
  limits: Partial<ConnectorLimits> = {},
  budget?: TunnelBudget,
  organization = 'organization'
) {
  const sent: Frame[] = []
  const closes: number[] = []
  const shared = budget ?? new TunnelBudget({ ...CONNECTOR_LIMITS, ...limits })
  const socket = {
    buffered: 0,
    result: 1,
    sendBinary: (data: Uint8Array) => {
      sent.push(decodeFrame(Buffer.from(data)))
      return socket.result
    },
    getBufferedAmount: () => socket.buffered,
    ping: () => 1,
    close: (code?: number) => void closes.push(code ?? 0),
    terminate: () => void closes.push(-1),
  }
  const session = new ConnectorSession('connection', 'hash', '1.0.0', socket, shared, organization)
  const open = () => {
    const stream = session.openStream()
    session.receive(encodeFrame(FrameType.Opened, stream.id))
    const errors: Error[] = []
    stream.on('error', (error) => errors.push(error))
    return { stream, errors }
  }
  const data = (stream: TunnelStream, bytes: string | Buffer) =>
    session.receive(encodeFrame(FrameType.Data, stream.id, Buffer.from(bytes)))
  return { session, sent, closes, socket, open, data, budget: shared }
}

const PING = '*1\r\n$4\r\nPING\r\n'
const allocated = (stream: TunnelStream) =>
  (stream as unknown as { partial: Buffer | null }).partial?.length ?? 0
const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

describe('a hostile connector', () => {
  const attacks: Array<[string, (id: number) => Buffer | string]> = [
    ['garbage', () => Buffer.from('GET / HTTP/1.1')],
    ['an empty message', () => Buffer.alloc(0)],
    ['a text message', () => 'hello'],
    ['a stream id never given out', (id) => encodeFrame(FrameType.Data, id + 1, Buffer.from('x'))],
    ['opening a stream itself', (id) => encodeFrame(FrameType.Open, id)],
    ['a welcome', () => encodeFrame(FrameType.Welcome, 0, Buffer.from('{}'))],
    ['OPENED twice', (id) => encodeFrame(FrameType.Opened, id)],
    ['credit nobody used', (id) => encodeWindow(id, 1)],
  ]
  test.each(attacks)('%s ends the socket and its streams', (_name, attack) => {
    const { session, closes, open } = setup()
    const { stream } = open()
    session.receive(attack(stream.id))
    expect(closes).toEqual([SocketClose.ProtocolError])
    expect(stream.destroyed).toBe(true)
    expect(session.isOpen).toBe(false)
    session.receive(encodeFrame(FrameType.Opened, stream.id))
    expect(closes.length).toBe(1)
  })

  test('data before the stream is open', () => {
    const { session, closes, data } = setup()
    data(session.openStream(), '+OK\r\n')
    expect(closes).toEqual([SocketClose.ProtocolError])
  })

  test('a flood of frames runs out of budget', () => {
    const { session, closes, open } = setup({ frames: { capacity: 100, refillPerSecond: 1 } })
    const { stream } = open()
    stream.destroy()
    // Late frames of a closed stream are normal, so they are ignored, but not for free.
    for (let i = 0; i < 120; i += 1) session.receive(encodeClose(stream.id, CloseReason.Normal))
    expect(closes).toEqual([SocketClose.ProtocolError])
  })

  test('random frames never throw and never leak budget', () => {
    let seed = 99
    const next = (below: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
      return (seed >>> 12) % below
    }
    const budget = new TunnelBudget(CONNECTOR_LIMITS)
    for (let round = 0; round < 2_000; round += 1) {
      const { session, open } = setup({}, budget)
      const { stream } = open()
      stream.write(PING)
      for (let i = 0; i < 20; i += 1) {
        const payload = Buffer.from(
          [
            '+OK\r\n',
            ':1\r\n',
            '$3\r\nabc\r\n',
            '*2\r\n',
            'x',
            '\r\n',
            '$99999999\r\n',
            '\0\0\0\x01',
          ][next(8)] as string
        )
        const frame = Buffer.concat([Buffer.from([next(9), 0, 0, 0, next(3)]), payload])
        session.receive(frame)
      }
      session.close(1000)
    }
    expect(budget.streams.size).toBe(0)
    expect(budget.held).toBe(0)
    expect(budget.unsent).toBe(0)
  })
})

describe('a hostile or broken Redis', () => {
  test('a reply nobody asked for ends only its stream', async () => {
    const { session, open, data, closes } = setup()
    const first = open()
    const second = open()
    first.stream.resume()
    first.stream.write(PING)
    data(first.stream, '+PONG\r\n')
    expect(first.stream.destroyed).toBe(false)
    data(first.stream, '+PONG\r\n')
    await tick()
    expect(first.errors[0]?.message).toContain('nobody asked for')
    expect(second.stream.destroyed).toBe(false)
    expect(closes).toEqual([])
    expect(session.openStreams).toBe(1)
  })

  test('an oversized reply is refused by its header', async () => {
    const { open, data } = setup()
    const { stream, errors } = open()
    let delivered = 0
    stream.on('data', (chunk: Buffer) => {
      delivered += chunk.length
    })
    stream.write(PING)
    data(stream, `$${512 * 1024 * 1024}\r\n`)
    await tick()
    expect(errors[0]?.message).toContain('too large')
    expect(delivered).toBe(0)
  })

  test('replies of one pipeline together have a limit', async () => {
    const { open, data, budget } = setup({ heldPerStream: 50_000 })
    const { stream, errors } = open()
    stream.resume()
    stream.write(PING.repeat(10))
    for (let i = 0; i < 6; i += 1) data(stream, `$10000\r\n${'x'.repeat(10_000)}\r\n`)
    await tick()
    expect(errors[0]?.message).toContain('too much data at once')
    expect(budget.held).toBe(0)
  })

  test('overlapping commands do not add up forever', async () => {
    const { open, data } = setup({ heldPerStream: 50_000 })
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    // There is always one command open, but each finished reply is free again.
    for (let i = 0; i < 100; i += 1) {
      stream.write(PING)
      data(stream, `$10000\r\n${'x'.repeat(10_000)}\r\n`)
      await tick()
    }
    expect(stream.destroyed).toBe(false)
    data(stream, '+PONG\r\n')
    await tick()
    expect(stream.heldCost).toBe(0)
  })

  test('a finished reply counts until it is read', async () => {
    const { open, data, budget } = setup()
    const { stream } = open()
    stream.write(PING)
    data(stream, `$20000\r\n${'x'.repeat(20_000)}\r\n`)
    expect(budget.held).toBeGreaterThan(20_000)
    stream.resume()
    await tick()
    expect(budget.held).toBe(0)
  })

  test.each([
    ['a command', 'The connection ended before Redis replied.'],
    ['nothing', undefined],
    ['only the greeting of ioredis', undefined],
  ])('a normal end with %s waiting', async (waiting, message) => {
    const { session, open, data } = setup()
    const { stream, errors } = open()
    stream.resume()
    if (waiting !== 'nothing') stream.write(PING)
    if (waiting === 'a command') {
      data(stream, '+PONG\r\n')
      stream.write(PING)
    }
    session.receive(encodeClose(stream.id, CloseReason.Normal))
    await tick()
    expect(stream.destroyed).toBe(true)
    expect(errors[0]?.message).toBe(message as string)
    expect(stream.refusal?.message).toBe(message as string)
  })

  test('a reply that begins in the piece in which the one before ends counts in full', async () => {
    const { open, data } = setup()
    const { stream } = open()
    stream.resume()
    for (let i = 0; i < 2; i += 1) {
      stream.write(PING)
      await tick()
    }
    data(stream, '+OK\r\n*10000\r\n')
    await tick()
    data(stream, ':1\r\n')
    expect(stream.heldCost).toBeGreaterThan(10_000 * ELEMENT_COST)
  })

  test('any replies in any pieces cost what a simple count over all bytes says', async () => {
    let seed = 7
    const next = (below: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
      return (seed >>> 12) % below
    }
    interface Extra {
      at: number
      cost: number
    }
    /** A random reply, and where in it something costs more than its bytes. */
    const reply = (depth: number): { bytes: string; extra: Extra[] } => {
      const kind = next(depth > 2 ? 5 : 7)
      if (kind === 0) return { bytes: '+OK\r\n', extra: [] }
      if (kind === 1) return { bytes: `:${next(1_000)}\r\n`, extra: [] }
      if (kind === 2) return { bytes: '$-1\r\n', extra: [] }
      if (kind === 3) return { bytes: '-ERR\r\n', extra: [{ at: 6, cost: ERROR_COST }] }
      if (kind === 4) {
        const text = '\r\nx'.repeat(next(next(4) === 0 ? 3_000 : 8))
        return { bytes: `$${text.length}\r\n${text}\r\n`, extra: [] }
      }
      const count = next(8)
      let bytes = `*${count}\r\n`
      const extra = [{ at: bytes.length, cost: count * ELEMENT_COST }]
      for (let i = 0; i < count; i += 1) {
        const element = reply(depth + 1)
        for (const { at, cost } of element.extra) extra.push({ at: at + bytes.length, cost })
        bytes += element.bytes
      }
      return { bytes, extra }
    }
    for (let round = 0; round < 150; round += 1) {
      // Nothing waits for a turn.
      const { open, data } = setup({ alwaysHeld: CONNECTOR_LIMITS.heldPerStream })
      const { stream, errors } = open()
      stream.resume()
      let bytes = ''
      const extra: Extra[] = []
      /** Where the last reply of each request ends. */
      const ends: number[] = []
      for (let requests = 1 + next(5); requests > 0; requests -= 1) {
        for (let commands = 1 + next(4); commands > 0; commands -= 1) {
          stream.write(PING)
          const one = reply(0)
          for (const { at, cost } of one.extra) extra.push({ at: at + bytes.length, cost })
          bytes += one.bytes
        }
        ends.push(bytes.length)
        await new Promise((resolve) => setImmediate(resolve))
      }
      const most = [8, 200, 3_000, 10_000][next(4)] as number
      for (let at = 0; at < bytes.length; ) {
        const until = Math.min(at + 1 + next(most), bytes.length)
        data(stream, bytes.slice(at, until))
        // What the reader has not taken counts too, so let it take everything and count again.
        await new Promise((resolve) => setImmediate(resolve))
        stream.deliverQueued()
        // A frame is measured in pieces of 4 KiB, and a small piece costs more than its bytes.
        for (let from = at; from < until; from += 4_096) {
          const size = Math.min(4_096, until - from)
          extra.push({ at: from + 0.5, cost: Math.max(0, MIN_CHUNK_COST - size) })
        }
        at = until
        const begin = Math.max(0, ...ends.filter((end) => end <= at))
        let expected = 0
        if (at < bytes.length) {
          expected = at - begin
          for (const { at: where, cost } of extra)
            if (where > begin && where <= at) expected += cost
        }
        const cost = stream.repliesCost - stream.spare
        expect({ round, at, cost }).toEqual({ round, at, cost: expected })
      }
      expect(errors).toEqual([])
    }
  })

  test('over the shared limit the largest stream goes', () => {
    const { open, data, budget } = setup({ heldTotal: 60_000 })
    const [large, small] = [open().stream, open().stream]
    for (const stream of [large, small]) {
      stream.resume()
      stream.write(PING.repeat(9))
    }
    for (let i = 0; i < 4; i += 1) data(large, `$10000\r\n${'x'.repeat(10_000)}\r\n`)
    for (let i = 0; i < 3; i += 1) data(small, `$10000\r\n${'x'.repeat(10_000)}\r\n`)
    expect(large.destroyed).toBe(true)
    expect(small.destroyed).toBe(false)
    expect(budget.held).toBe(small.heldCost)
  })

  test('a reply in tiny frames is charged for the buffers, and released with them', async () => {
    const { open, data, budget } = setup({ replyCost: 1_000_000 })
    const { stream, errors } = open()
    stream.resume()
    stream.write(PING)
    data(stream, '$900000\r\n')
    for (let i = 0; i < 1_000; i += 1) data(stream, 'x')
    expect(budget.held).toBeGreaterThan(1_000 * 220)
    for (let i = 0; i < 2_000 && !stream.destroyed; i += 1) data(stream, 'x')
    await tick()
    expect(errors[0]?.message).toContain('too large')
    expect(budget.held).toBe(0)

    const small = open().stream
    small.resume()
    small.write(PING)
    for (const byte of `$500\r\n${'x'.repeat(500)}\r`) data(small, byte)
    expect(budget.held).toBeGreaterThan(500 * 220)
    data(small, '\n')
    await tick()
    expect(budget.held).toBe(0)
  })

  test('finished replies in tiny frames count in full until they are read', async () => {
    const { open, data, budget } = setup()
    const { stream } = open()
    stream.write(PING.repeat(1_000))
    for (let i = 0; i < 1_000; i += 1) data(stream, ':1\r\n')
    expect(budget.held).toBeGreaterThan(1_000 * 220)
    stream.read(10)
    expect(budget.held).toBeGreaterThan(1_000 * 220)
    stream.resume()
    await tick()
    expect(budget.held).toBe(0)
  })

  test('a drip of bytes does not keep a reply alive', async () => {
    const { open, data, budget } = setup()
    const { stream, errors } = open()
    stream.resume()
    const clock = Date.now
    const start = clock()
    try {
      // An hour without commands before does not count.
      Date.now = () => start + 3_600_000
      stream.write(PING)
      data(stream, `$${5 * 1024 * 1024}\r\n`)
      let minutes = 0
      for (; minutes < 60 && !stream.destroyed; minutes += 0.5) {
        const now = start + 3_600_000 + minutes * 60_000
        Date.now = () => now
        data(stream, 'x')
        stream.checkStalled(now)
      }
      expect(minutes).toBeGreaterThan(4.9)
      expect(minutes).toBeLessThan(6)
    } finally {
      Date.now = clock
    }
    await tick()
    expect(errors[0]?.message).toContain('took too long')
    expect(budget.held).toBe(0)
  })

  test('a busy stream whose replies all arrive has no time limit', async () => {
    const { open, data } = setup()
    const { stream } = open()
    stream.resume()
    const clock = Date.now
    const start = clock()
    try {
      stream.write(PING)
      for (let minute = 0; minute < 60; minute += 1) {
        const now = start + minute * 60_000
        Date.now = () => now
        // There is always one command open.
        stream.write(PING)
        data(stream, '+PONG\r\n')
        stream.checkStalled(now)
        await tick()
      }
    } finally {
      Date.now = clock
    }
    expect(stream.destroyed).toBe(false)
  })

  test('over the shared limit the organization that uses the most pays', () => {
    const budget = new TunnelBudget({ ...CONNECTOR_LIMITS, heldTotal: 64_000 })
    const start = (organization: string, bytes: number) => {
      const { open, data } = setup({}, budget, organization)
      const { stream } = open()
      stream.resume()
      stream.write(PING)
      data(stream, `$30000\r\n${'x'.repeat(bytes)}`)
      return stream
    }
    const hoard = Array.from({ length: 12 }, () => start('hoarder', 5_000))
    const honest = start('other', 20_000)
    expect(honest.destroyed).toBe(false)
    expect(hoard.filter(({ destroyed }) => destroyed).length).toBeGreaterThan(0)
    expect(budget.held).toBeLessThanOrEqual(64_000)
  })

  test('data that waits does not count twice when there is room for it in the buffer', () => {
    // The rate is used up after the first piece, so everything after it waits.
    const budget = new TunnelBudget({
      ...CONNECTOR_LIMITS,
      heldTotal: 200_000,
      replyRate: { capacity: 1, refillPerSecond: 1 },
    })
    const start = (organization: string, bytes: number) => {
      const { open, data } = setup({}, budget, organization)
      const { stream } = open()
      stream.resume()
      stream.write(PING)
      data(stream, `$60000\r\n${'x'.repeat(bytes)}`)
      return stream
    }
    const honest = start('honest', 29_000)
    expect(honest.heldCost).toBeGreaterThan(40_000)
    const others = Array.from({ length: 6 }, (_, i) => start(`other ${i}`, 32_000))
    expect(others.some(({ destroyed }) => destroyed)).toBe(true)
    expect(honest.destroyed).toBe(false)
    for (const stream of [...budget.streams]) stream.destroy()
    expect(budget.held).toBe(0)
  })

  test('an organization that went over a limit waits before its next stream', async () => {
    const { open, data, budget } = setup({ replyCost: 1_000 })
    const { stream, errors } = open()
    stream.write(PING)
    data(stream, '$5000\r\n')
    await tick()
    expect(errors[0]?.message).toContain('too large')
    expect(budget.isPaused('organization')).toBe(true)
    expect(budget.isPaused('other')).toBe(false)
    const clock = Date.now
    const later = clock() + CONNECTOR_LIMITS.pauseMs + 1
    Date.now = () => later
    expect(budget.isPaused('organization')).toBe(false)
    Date.now = clock
  })

  test('frames are counted for all sockets of an organization', () => {
    const frames = { capacity: 100, refillPerSecond: 1 }
    const budget = new TunnelBudget({ ...CONNECTOR_LIMITS, frames })
    const reply = (organization: string) => {
      const { open, data, closes } = setup({}, budget, organization)
      const { stream } = open()
      stream.resume()
      stream.write(PING)
      data(stream, '$900\r\n')
      return { closes, one: () => data(stream, 'x') }
    }
    const sockets = Array.from({ length: 4 }, () => reply('flooding'))
    const other = reply('other')
    for (let i = 0; i < 40; i += 1) for (const { one } of sockets) one()
    expect(sockets.map(({ closes }) => closes)).toEqual(Array(4).fill([SocketClose.ProtocolError]))
    other.one()
    expect(other.closes).toEqual([])
  })

  test('large frames and answers to commands hardly count', () => {
    const { open, data, closes } = setup({ frames: { capacity: 100, refillPerSecond: 0.001 } })
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    data(stream, `$${500 * 1_448}\r\n`)
    for (let i = 0; i < 500; i += 1) data(stream, 'x'.repeat(1_448))
    data(stream, '\r\n')
    for (let i = 0; i < 200; i += 1) {
      stream.write(PING)
      data(stream, '+PONG\r\n')
    }
    expect(closes).toEqual([])
  })

  test('finished replies are passed on no faster than agreed, and all arrive', async () => {
    const { session, open, data, budget } = setup({
      replyRate: { capacity: 1_000_000, refillPerSecond: 20_000_000 },
    })
    const { stream, errors } = open()
    let received = 0
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
    })
    const started = Date.now()
    // Each of these four bytes costs 1 KiB, so all together 8 MiB, but only 32 KiB of credit.
    stream.write(PING.repeat(8_192))
    data(stream, '-E\r\n'.repeat(8_192))
    session.receive(encodeClose(stream.id, CloseReason.Normal))
    // The first piece uses up what is allowed at once. The rest takes at least 0.3 s.
    expect(budget.held).toBeGreaterThan(10_000)
    expect(stream.destroyed).toBe(false)
    const deadline = Date.now() + 15_000
    while (!stream.destroyed && Date.now() < deadline) await tick()
    expect(received).toBe(32_768)
    expect(Date.now() - started).toBeGreaterThan(150)
    expect(errors).toEqual([])
    expect(budget.held).toBe(0)
  })

  test('waiting organizations are served in turn, whatever they have waiting', async () => {
    const budget = new TunnelBudget({
      ...CONNECTOR_LIMITS,
      replyRate: { capacity: 1, refillPerSecond: 100_000_000 },
      // Only the rate matters here, not the turns.
      alwaysHeld: Number.POSITIVE_INFINITY,
    })
    const [greedy, modest] = [setup({}, budget, 'greedy'), setup({}, budget, 'modest')]
    const a = Array.from({ length: 6 }, () => greedy.open().stream)
    const b = modest.open().stream
    let untouched = -1
    for (const stream of a) {
      stream.resume()
      stream.write(PING.repeat(8_192))
      greedy.data(stream, '-E\r\n'.repeat(8_192))
    }
    b.on('data', () => {
      if (untouched < 0) untouched = a.filter(({ repliesCost }) => repliesCost === 0).length
    })
    b.write(PING)
    modest.data(b, '+PONG\r\n')
    await until(() => untouched >= 0, 'the small reply')
    // It did not wait for the six of the other organization.
    expect(untouched).toBeGreaterThan(3)
    for (const stream of [...a, b]) stream.destroy()
  })

  test('ioredis never gets a string in pieces, whatever the pieces are', () => {
    const Parser = require(
      require.resolve('redis-parser', { paths: [require.resolve('ioredis')] })
    ) as new (
      options: Record<string, unknown>
    ) => { bufferCache: Buffer[]; execute(data: Buffer): void }
    const parser = (replies: unknown[]) => {
      const add = (reply: unknown) => replies.push(reply)
      return new Parser({
        returnBuffers: true,
        returnReply: add,
        returnError: add,
        returnFatalError: add,
      })
    }
    let seed = 5
    const next = (below: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
      return (seed >>> 12) % below
    }
    const value = (depth: number): string => {
      const kind = next(depth > 3 ? 5 : 7)
      if (kind === 0) return `+${'O'.repeat(next(300))}\r\n`
      if (kind === 1) return `:${next(1_000)}\r\n`
      if (kind === 2) return '$-1\r\n'
      if (kind === 3) return `-ERR ${next(9)}\r\n`
      if (kind === 4) {
        const text = '\r\n*$x'.repeat(next(60))
        return `$${text.length}\r\n${text}\r\n`
      }
      const count = next(6)
      return `*${count}\r\n${Array.from({ length: count }, () => value(depth + 1)).join('')}`
    }
    for (let round = 0; round < 400; round += 1) {
      const count = 1 + next(4)
      const bytes = Buffer.from(Array.from({ length: count }, () => value(0)).join(''))
      const { open, data, budget } = setup()
      const { stream } = open()
      stream.write(PING.repeat(count))
      const received: unknown[] = []
      const reader = parser(received)
      const largest = 1 + next(80)
      for (let at = 0; at < bytes.length; ) {
        const size = 1 + next(largest)
        data(stream, bytes.subarray(at, at + size))
        at += size
        for (let chunk = stream.read(); chunk !== null; chunk = stream.read()) {
          reader.execute(chunk as Buffer)
        }
        expect(reader.bufferCache.length).toBe(0)
      }
      const expected: unknown[] = []
      parser(expected).execute(bytes)
      expect(received.map(String)).toEqual(expected.map(String))
      expect(JSON.stringify(received)).toBe(JSON.stringify(expected))
      expect(budget.held).toBe(0)
    }
  })

  test('silence after a command ends the stream, silence without one does not', async () => {
    const { open } = setup()
    const waiting = open()
    const idle = open()
    waiting.stream.write(PING)
    const later = Date.now() + CONNECTOR_LIMITS.stallMs + 1
    waiting.stream.checkStalled(later)
    idle.stream.checkStalled(later)
    await tick()
    expect(waiting.errors[0]?.message).toContain('did not answer')
    expect(idle.stream.destroyed).toBe(false)
  })
})

describe('a ping of a session', () => {
  test('that was answered is followed by another one, however fast the answer was', () => {
    const { session, socket } = setup({ probeMs: 1_000 })
    let pings = 0
    socket.ping = () => {
      pings += 1
      return 1
    }
    // The answer comes in the same millisecond, or the clock was set back in between.
    const now = Date.now() + 10
    expect(session.isDead(now)).toBe(false)
    session.receiveControl()
    expect(session.isDead(now + 5_000)).toBe(false)
    expect(pings).toBe(2)
    expect(session.isDead(now + 5_999)).toBe(false)
    expect(session.isDead(now + 6_000)).toBe(true)
    expect(pings).toBe(2)
  })
})

describe('when all streams are taken', () => {
  // The clock stands still, however long a test really takes.
  const clock = Date.now
  let at = 0
  beforeEach(() => {
    const began = clock()
    at = 0
    Date.now = () => began + at
  })
  afterEach(() => {
    Date.now = clock
  })
  /** Runs `ms` after the test began. */
  function later(ms: number, run: () => void) {
    at = ms
    run()
  }

  /** Opens streams the way the hub does. */
  function room(streams: number) {
    const budget = new TunnelBudget({ ...CONNECTOR_LIMITS, streams })
    const open = (organization: string) =>
      budget.makeRoomForStream(organization) ? setup({}, budget, organization) : null
    const take = (organization: string, count: number) =>
      Array.from({ length: count }, () => {
        const opened = open(organization)?.open()
        if (!opened) throw new Error('No room')
        opened.stream.write(PING)
        return opened.stream
      })
    const ended = (all: TunnelStream[]) => all.filter(({ destroyed }) => destroyed).length
    return { budget, open, take, ended }
  }

  test('the organization with the most gives way, until both have about the same', () => {
    const { budget, open, take, ended } = room(11)
    const small = take('small', 2)
    const large = take('large', 9)
    const newcomer = take('newcomer', 4)
    expect(ended(large)).toBe(4)
    expect(ended([...small, ...newcomer])).toBe(0)
    // Now 5 and 4. From here on they would only push each other out in turn.
    expect(open('newcomer')).toBeNull()
    expect(open('large')).toBeNull()
    expect(budget.streams.size).toBe(11)
  })

  test('two working streams are never taken, whoever asks', () => {
    const { open, take, ended } = room(10)
    const all = Array.from({ length: 5 }, (_, i) => take(`organization ${i}`, 2)).flat()
    expect(open('newcomer')).toBeNull()
    expect(open('organization 0')).toBeNull()
    expect(ended(all)).toBe(0)
  })

  /** Answers the command of `take`, so that the stream is idle. */
  const answer = (stream: TunnelStream) => {
    stream.resume()
    stream.receive(Buffer.from('+PONG\r\n'))
  }

  test('one without a command gives way, the one idle for longest first', () => {
    const { open, take, ended } = room(3)
    const [first, second, third] = ['a', 'b', 'c'].flatMap((name) => take(name, 1)) as [
      TunnelStream,
      TunnelStream,
      TunnelStream,
    ]
    later(1, () => answer(second))
    later(2, () => answer(first))
    later(CONNECTOR_LIMITS.idleMs, () => expect(open('newcomer')).toBeNull())
    later(CONNECTOR_LIMITS.idleMs + 100, () => {
      take('newcomer', 1)
      expect(second.destroyed).toBe(true)
      take('another', 1)
      expect(first.destroyed).toBe(true)
      expect(open('one more')).toBeNull()
      expect(ended([third])).toBe(0)
    })
  })

  test('and one that gets no answer for long, but the idle ones first', () => {
    const { open, take } = room(2)
    const [stuck, idle] = [take('stuck', 1)[0], take('idle', 1)[0]] as [TunnelStream, TunnelStream]
    later(CONNECTOR_LIMITS.busyMs - 1_000, () => answer(idle))
    later(CONNECTOR_LIMITS.busyMs + 100, () => {
      take('newcomer', 1)
      expect(idle.destroyed).toBe(true)
      expect(stuck.destroyed).toBe(false)
      const another = take('another', 1)
      expect(stuck.destroyed).toBe(true)
      expect(open('one more')).toBeNull()
      // It wasted a place while others needed one, so now it waits until there is a free one.
      later(CONNECTOR_LIMITS.busyMs + 600, () => {
        for (const stream of another) answer(stream)
      })
    })
    later(2 * CONNECTOR_LIMITS.busyMs + 1_000, () => {
      expect(open('stuck')).toBeNull()
      take('one more', 1)
    })
    later(CONNECTOR_LIMITS.busyMs + CONNECTOR_LIMITS.turnWaitMs + 200, () => {
      expect(open('stuck')).not.toBeNull()
    })
  })

  test('streams of an organization that wasted one go first', () => {
    const { open, take, ended } = room(4)
    const stuck = take('stuck', 1)
    const honest = take('honest', 1)
    later(CONNECTOR_LIMITS.busyMs + 100, () => {
      const fresh = take('stuck', 2)
      for (const stream of honest) answer(stream)
      take('newcomer', 1)
      expect(ended(stuck)).toBe(1)
      take('another', 1)
      expect(ended(fresh)).toBe(1)
      expect(ended(honest)).toBe(0)
      expect(open('stuck')).toBeNull()
    })
  })

  test('but not for an organization that already has more', () => {
    const { open, take, ended } = room(4)
    const small = take('small', 1)
    const large = take('large', 3)
    later(CONNECTOR_LIMITS.busyMs + 100, () => {
      expect(open('large')).not.toBeNull()
      expect(ended(small)).toBe(0)
      expect(ended(large)).toBe(1)
    })
  })

  test('of an organization with more, an idle one goes before one that works', () => {
    const { take } = room(4)
    const [working, idle] = take('large', 4) as [TunnelStream, TunnelStream]
    later(CONNECTOR_LIMITS.busyMs - 2_000, () => answer(idle))
    later(CONNECTOR_LIMITS.busyMs - 1_000, () => {
      take('newcomer', 1)
      expect(idle.destroyed).toBe(true)
      expect(working.destroyed).toBe(false)
    })
  })

  test('a byte now and then does not keep a place', () => {
    const { budget, take } = room(1)
    const { stream, data } = trickling(budget)
    for (let ms = 4_000; ms < CONNECTOR_LIMITS.busyMs; ms += 4_000) {
      later(ms, () => data(stream, 'x'))
    }
    later(CONNECTOR_LIMITS.busyMs - 1, () => {
      expect(budget.makeRoomForStream('newcomer')).toBe(false)
    })
    later(CONNECTOR_LIMITS.busyMs, () => {
      take('newcomer', 1)
      expect(stream.destroyed).toBe(true)
      expect(budget.makeRoomForStream('trickles')).toBe(false)
    })
  })

  function trickling(budget: TunnelBudget) {
    const { open, data } = setup({}, budget, 'trickles')
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    data(stream, '$60000\r\n')
    return { stream, data }
  }

  test('nor does one that the connector never opens', () => {
    const { budget, take } = room(1)
    const waiting = setup({}, budget, 'silent').session.openStream()
    waiting.on('error', () => {})
    later(CONNECTOR_LIMITS.busyMs, () => {
      take('newcomer', 1)
      expect(waiting.destroyed).toBe(true)
    })
  })

  test('one whose data waits for this side goes too, but is not to blame', () => {
    const budget = new TunnelBudget({
      ...CONNECTOR_LIMITS,
      streams: 1,
      replyRate: { capacity: 1, refillPerSecond: 0 },
    })
    const { open, data } = setup({}, budget, 'waits')
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    data(stream, `$60000\r\n${'x'.repeat(30_000)}`)
    later(CONNECTOR_LIMITS.busyMs, () => {
      expect(budget.makeRoomForStream('newcomer')).toBe(true)
      expect(stream.destroyed).toBe(true)
      setup({}, budget, 'newcomer').open()
    })
    later(CONNECTOR_LIMITS.busyMs + CONNECTOR_LIMITS.idleMs, () => {
      expect(budget.makeRoomForStream('waits')).toBe(true)
    })
  })

  test('an organization stays last when a large reply of it ends', () => {
    const { budget, open, take } = room(2)
    take('stuck', 1)
    const large = setup({}, budget, 'stuck')
    const { stream } = large.open()
    stream.resume()
    later(CONNECTOR_LIMITS.busyMs - 1_000, () => stream.write(PING))
    later(CONNECTOR_LIMITS.busyMs, () => {
      take('newcomer', 1)
      ;(budget as unknown as { turn: TunnelStream }).turn = stream
      budget.endTurn(stream)
      take('another', 1)
      expect(stream.destroyed).toBe(true)
      expect(open('stuck')).toBeNull()
    })
  })
})

describe('garbage', () => {
  function counting(collectAfter: number, more: Partial<ConnectorLimits> = {}) {
    let collected = 0
    const limits = { ...CONNECTOR_LIMITS, collectAfter, collectEveryMs: 0, ...more }
    const budget = new TunnelBudget(limits, () => {
      collected += 1
    })
    return { ...setup({}, budget), collected: () => collected }
  }
  // Its timer was set before this one.
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5))

  test('is collected after so much was delivered, and not for every page', async () => {
    const { open, data, collected } = counting(100_000)
    const { stream } = open()
    stream.resume()
    const load = async () => {
      stream.write(PING)
      data(stream, `$30000\r\n${'x'.repeat(30_000)}\r\n`)
      await settled()
    }
    // One page is about 47,000: the string, and the smaller buffer it began in.
    for (let i = 0; i < 2; i += 1) await load()
    expect(collected()).toBe(0)
    for (let i = 0; i < 4; i += 1) await load()
    expect(collected()).toBe(2)
  })

  test('is not collected again before some time has passed', async () => {
    const { budget, collected } = counting(100, { collectEveryMs: 60_000 })
    for (let i = 0; i < 2; i += 1) {
      budget.discard(100)
      await settled()
      expect(collected()).toBe(1)
    }
    const soon = counting(100, { collectEveryMs: 50 })
    for (let i = 0; i < 2; i += 1) {
      soon.budget.discard(100)
      await until(() => soon.collected() === i + 1, 'the collection')
    }
  })

  test('is collected also after the clock was set back', async () => {
    const { budget, collected } = counting(100, { collectEveryMs: 20 })
    const clock = Date.now
    try {
      for (let i = 0; i < 2; i += 1) {
        budget.discard(100)
        await Bun.sleep(100)
        expect(collected()).toBe(i + 1)
        Date.now = () => clock() - 3_600_000
      }
    } finally {
      Date.now = clock
    }
  })

  const nothingPassedOn = { replyRate: { capacity: 0, refillPerSecond: 0 } }

  test('counts what is thrown away before anybody read it', async () => {
    // Nothing is passed on, so only the end of the stream can count it.
    const { open, data, collected } = counting(100_000, nothingPassedOn)
    const { stream } = open()
    stream.write(PING)
    for (let i = 0; i < 4; i += 1) data(stream, 'x'.repeat(30_000))
    await settled()
    expect(collected()).toBe(0)
    stream.destroy()
    await settled()
    expect(collected()).toBe(1)
  })

  test('counts what was passed on only once', async () => {
    const { open, data, collected } = counting(200_000)
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    // About 160,000 with the smaller buffers, all of it passed on.
    data(stream, '*3\r\n')
    for (let i = 0; i < 2; i += 1) {
      data(stream, '$60000\r\n')
      for (let sent = 0; sent < 60_000; sent += 30_000) data(stream, 'x'.repeat(30_000))
      data(stream, '\r\n')
    }
    expect(stream.heldCost).toBeGreaterThan(60_000)
    stream.destroy()
    await settled()
    expect(collected()).toBe(0)
  })

  test('counts large commands with everything that was made of them', async () => {
    const command = `*1\r\n$30000\r\n${'x'.repeat(30_000)}\r\n`
    const { open, data, collected } = counting(100_000)
    const [answered, ended] = [open().stream, open().stream]
    answered.write(command)
    await settled()
    expect(collected()).toBe(0)
    data(answered, '+OK\r\n')
    await settled()
    expect(collected()).toBe(1)
    ended.write(command)
    ended.destroy()
    await settled()
    expect(collected()).toBe(2)
  })
})

describe('large replies of several organizations', () => {
  const limits = {
    ...CONNECTOR_LIMITS,
    alwaysHeld: 8_192,
    heldWithoutTurn: 20_000,
    heldWithoutTurnTotal: 30_000,
    // A reply here can be in its window and in its buffer at the same time.
    heldPerStream: 210_000,
    heldTotal: 600_000,
    minBytesPerMs: 10,
  }
  const reply = `$100000\r\n${'x'.repeat(100_000)}\r\n`

  /** Asks once and gets the first `bytes` of a reply of 100,000. */
  function load(budget: TunnelBudget, organization: string, bytes: number) {
    const { open, data } = setup({}, budget, organization)
    const { stream, errors } = open()
    const load = {
      stream,
      errors,
      received: 0,
      more: (from: number, to = reply.length) => {
        for (let at = from; at < to; at += 30_000) {
          data(stream, reply.slice(at, Math.min(to, at + 30_000)))
        }
      },
    }
    stream.on('data', (chunk: Buffer) => {
      load.received += chunk.length
    })
    stream.write(PING)
    load.more(0, bytes)
    return load
  }

  /** Many organizations that each send the first `bytes` of a reply and then nothing. */
  const stall = (budget: TunnelBudget, count: number, bytes: number) =>
    Array.from({ length: count }, (_, i) => load(budget, `stalled ${i}`, bytes))

  /** Runs with a clock that only moves when told to. */
  async function withClock(run: (forward: (ms: number) => void) => Promise<void>) {
    const clock = Date.now
    let now = clock()
    Date.now = () => now
    try {
      await run((ms) => {
        now += ms
      })
    } finally {
      Date.now = clock
    }
  }
  const pastChecks = () => new Promise((resolve) => setTimeout(resolve, 250))

  test('take turns, so that all arrive and none is cut', async () => {
    const budget = new TunnelBudget({ ...limits, heldTotal: 1_100_000 })
    const loads = Array.from({ length: 5 }, (_, i) => load(budget, `organization ${i}`, 100_000))
    // Everything was sent, but only so much was passed on. The rest waits in the windows.
    const kept = () => loads.reduce((sum, { stream }) => sum + stream.repliesCost, 0)
    let most = kept()
    expect(most).toBeLessThan(110_000)
    for (const { more, stream } of loads) {
      stream.on('data', () => {
        most = Math.max(most, kept())
      })
      more(100_000)
    }
    await until(() => loads.every(({ received }) => received === reply.length), 'all replies')
    expect(most).toBeLessThan(180_000)
    expect(budget.held).toBe(0)
  })

  test('a small reply does not wait for large ones', async () => {
    const budget = new TunnelBudget(limits)
    const large = Array.from({ length: 3 }, (_, i) => load(budget, `organization ${i}`, 60_000))
    await until(() => large.some(({ stream }) => budget.hasTurn(stream)), 'a turn')
    const { open, data } = setup({}, budget, 'small')
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    data(stream, `$8000\r\n${'x'.repeat(8_000)}\r\n`)
    await tick()
    expect(stream.heldCost).toBe(0)
    for (const { stream } of large) {
      expect(stream.destroyed).toBe(false)
      stream.destroy()
    }
  })

  test('nor for a large one of its own organization that waits', async () => {
    const budget = new TunnelBudget(limits)
    const first = load(budget, 'other', 60_000)
    await until(() => budget.hasTurn(first.stream), 'the turn of the other')
    // Several, because together they hold all that one organization may.
    const waiting = Array.from({ length: 4 }, () => load(budget, 'mine', 60_000))
    await pastChecks()
    const { open, data } = setup({}, budget, 'mine')
    const { stream } = open()
    let received = 0
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
    })
    for (let i = 0; i < 20; i += 1) {
      stream.write(PING)
      data(stream, `$8000\r\n${'x'.repeat(8_000)}\r\n`)
      await tick()
    }
    expect(received).toBe(20 * '$8000\r\n\r\n'.length + 20 * 8_000)
    expect(budget.hasTurn(first.stream)).toBe(true)
    for (const { stream } of [first, ...waiting]) {
      expect(stream.destroyed).toBe(false)
      stream.destroy()
    }
    expect(budget.held).toBe(0)
  })

  test('nor do replies that never end just below the limit keep anybody waiting', async () => {
    const budget = new TunnelBudget({ ...limits, heldTotal: 1_000_000 })
    const slow = load(budget, 'slow', 60_000)
    await until(() => budget.hasTurn(slow.stream), 'the turn')
    const stalled = stall(budget, 17, 4_000)
    const { open, data } = setup({}, budget, 'honest')
    const { stream } = open()
    let received = 0
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
    })
    stream.write(PING)
    data(stream, `$25000\r\n${'x'.repeat(25_000)}\r\n`)
    await tick()
    expect(received).toBe('$25000\r\n\r\n'.length + 25_000)
    for (const { stream } of [slow, ...stalled]) stream.destroy()
    expect(budget.held).toBe(0)
  })

  test('however many there are, the total has a hard limit', async () => {
    const budget = new TunnelBudget(limits)
    stall(budget, 100, 25_000)
    await pastChecks()
    expect(budget.held).toBeLessThanOrEqual(limits.heldTotal)
    for (const stream of [...budget.streams]) stream.destroy()
    expect(budget.held).toBe(0)
  })

  test('a reply takes the memory of what arrived, not of what it announces', () => {
    const { open, data, budget } = setup()
    const { stream } = open()
    stream.resume()
    stream.write(PING)
    data(stream, '$16000000\r\nx')
    expect(allocated(stream)).toBeLessThan(1_024)
    for (let sent = 0; sent < 200_000; sent += 1_000) {
      data(stream, 'x'.repeat(1_000))
      expect(allocated(stream)).toBeLessThanOrEqual(stream.heldCost)
    }
    expect(allocated(stream)).toBeLessThan(1_000_000)
    stream.destroy()
    expect(budget.held).toBe(0)
  })

  test.each([
    'the rate is used up',
    'it waited for its turn',
  ])('a reader that throws after %s stops only its own stream', async (why) => {
    const paced = why === 'the rate is used up'
    const budget = new TunnelBudget({
      ...limits,
      ...(paced ? { replyRate: { capacity: 100_000, refillPerSecond: 4_000_000 } } : {}),
    })
    const first = load(budget, 'first', 60_000)
    if (!paced) await until(() => budget.hasTurn(first.stream), 'the turn')
    const [bad, good] = [load(budget, 'bad', 60_000), load(budget, 'good', 60_000)]
    const push = bad.stream.push.bind(bad.stream)
    bad.stream.push = (chunk: unknown) => {
      push(chunk)
      throw new Error('reader')
    }
    first.more(60_000)
    bad.more(60_000)
    good.more(60_000)
    expect(good.received).toBeLessThan(reply.length)
    await until(() => first.received + good.received === 2 * reply.length, 'the other replies')
    await until(() => bad.stream.destroyed, 'the end of the stream')
    expect(bad.errors[0]?.message).toBe('reader')
    expect(budget.held).toBe(0)
  })

  test('the next turn goes to the organization that waited longest for one', async () => {
    const budget = new TunnelBudget(limits)
    const first = load(budget, 'a', 60_000)
    await until(() => budget.hasTurn(first.stream), 'the first turn')
    const second = load(budget, 'a', 60_000)
    const other = load(budget, 'b', 60_000)
    await pastChecks()
    expect(budget.hasTurn(first.stream)).toBe(true)
    first.more(60_000)
    await until(() => budget.hasTurn(other.stream), 'the turn of the other organization')
    other.more(60_000)
    await until(() => budget.hasTurn(second.stream), 'the second turn of the first')
    for (const { stream } of [first, second, other]) stream.destroy()
    expect(budget.held).toBe(0)
  })

  test('one that stops arriving is cut, but only while others wait', () =>
    withClock(async (forward) => {
      const budget = new TunnelBudget(limits)
      const stalled = load(budget, 'stalled', 60_000)
      await until(() => budget.hasTurn(stalled.stream), 'the first turn', 5_000)
      forward(20_000)
      await pastChecks()
      expect(stalled.stream.destroyed).toBe(false)
      const honest = load(budget, 'honest', 60_000)
      await pastChecks()
      expect(stalled.stream.destroyed).toBe(false)
      forward(limits.patienceMs)
      await until(() => budget.hasTurn(honest.stream), 'the turn')
      expect(stalled.errors[0]?.message).toContain('too slowly')
      honest.stream.destroy()
    }))

  test('one that keeps the lowest rate is not cut, however long it takes', () =>
    withClock(async (forward) => {
      const budget = new TunnelBudget(limits)
      const slow = load(budget, 'slow', 30_000)
      await until(() => budget.hasTurn(slow.stream), 'the first turn')
      const other = load(budget, 'other', 60_000)
      for (let at = 30_000; at < 100_000; at += 10_000) {
        forward(1_000)
        slow.more(at, at + 10_000)
        await pastChecks()
        expect(slow.stream.destroyed).toBe(false)
      }
      expect(other.stream.destroyed).toBe(false)
      slow.more(100_000)
      await until(() => slow.received === reply.length, 'the slow reply')
      other.stream.destroy()
    }))

  test('waiting has an end, with a message and without a pause', () =>
    withClock(async (forward) => {
      const budget = new TunnelBudget({ ...limits, minBytesPerMs: 0.001, patienceMs: 1_000_000 })
      const first = load(budget, 'first', 60_000)
      await until(() => budget.hasTurn(first.stream), 'the first turn')
      const other = load(budget, 'other', 60_000)
      forward(limits.turnWaitMs - 1)
      other.stream.checkStalled(Date.now())
      await pastChecks()
      expect(other.stream.destroyed).toBe(false)
      forward(1)
      await until(() => other.stream.destroyed, 'the end')
      expect(other.errors[0]?.message).toContain('Try again in a moment')
      expect(budget.isPaused('other')).toBe(false)
      first.stream.destroy()
    }))

  test.each([
    ['of one page add up', true],
    ['of two people on one connection do not', false],
  ])('replies %s', async (_, together) => {
    const { open, data } = setup({ ...limits, heldPerStream: 150_000 })
    const { stream, errors } = open()
    let received = 0
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
    })
    stream.write(PING)
    if (!together) await tick()
    stream.write(PING)
    for (const total of [reply.length, 2 * reply.length]) {
      for (let at = 0; at < reply.length; at += 30_000) {
        data(stream, reply.slice(at, at + 30_000))
        await until(() => stream.destroyed || stream.heldCost === stream.repliesCost, 'its turn')
      }
      await until(() => stream.destroyed || received === total, 'the reply')
    }
    await tick()
    expect(errors.map(({ message }) => message.includes('too much data'))).toEqual(
      together ? [true] : []
    )
    stream.destroy()
  })
})

describe('flow control', () => {
  test('sends no more than the connector has room for', async () => {
    const { session, sent, open } = setup()
    const { stream } = open()
    const size = STREAM_WINDOW_BYTES + 100_000
    stream.write(Buffer.from(`*1\r\n$${size}\r\n${'x'.repeat(size)}\r\n`))
    const bytes = () =>
      sent
        .filter(({ type }) => type === FrameType.Data)
        .reduce((sum, { payload }) => sum + payload.length, 0)
    expect(bytes()).toBe(STREAM_WINDOW_BYTES)
    expect(sent.every(({ payload }) => payload.length <= MAX_PAYLOAD_BYTES)).toBe(true)
    session.receive(encodeWindow(stream.id, 50_000))
    expect(bytes()).toBe(STREAM_WINDOW_BYTES + 50_000)
    session.receive(encodeWindow(stream.id, STREAM_WINDOW_BYTES))
    expect(bytes()).toBe(size + `*1\r\n$${size}\r\n\r\n`.length)
    expect(stream.writableLength).toBe(0)
  })

  test('gives up on a connector that never takes anything', async () => {
    const { open, budget } = setup({ unsentPerStream: 1_000_000 })
    const { stream, errors } = open()
    for (let i = 0; i < 20 && !stream.destroyed; i += 1) stream.write(Buffer.alloc(100_000, '+'))
    await tick()
    expect(errors.length).toBe(1)
    expect(budget.unsent).toBe(0)
  })

  test('commands count until they are answered, also when the connector took them', async () => {
    const { session, open, data, budget } = setup({ unsentTotal: 500_000 })
    const [first, second] = [open(), open()]
    const command = `*1\r\n$300000\r\n${'x'.repeat(300_000)}\r\n`
    first.stream.write(command)
    session.receive(encodeWindow(first.stream.id, STREAM_WINDOW_BYTES))
    expect(first.stream.writableLength).toBe(0)
    expect(budget.unsent).toBe(command.length)
    data(first.stream, '+OK\r\n')
    expect(budget.unsent).toBe(0)
    second.stream.write(command)
    first.stream.write(command)
    await tick()
    expect([...first.errors, ...second.errors].length).toBe(1)
    expect(budget.unsent).toBe(command.length)
  })

  test('a command answered before it was sent counts until it is sent or the stream ends', () => {
    const { session, open, data, budget } = setup()
    const { stream, errors } = open()
    const command = `*1\r\n$900000\r\n${'x'.repeat(900_000)}\r\n`
    stream.write(command)
    data(stream, '+OK\r\n')
    expect(errors).toEqual([])
    // Only a part of it was sent, but the buffer is in memory as a whole.
    while (stream.writableLength > 0) {
      expect(budget.unsent).toBe(command.length)
      session.receive(encodeWindow(stream.id, STREAM_WINDOW_BYTES))
    }
    expect(budget.unsent).toBe(0)

    stream.write(command)
    data(stream, '+OK\r\n')
    expect(budget.unsent).toBe(command.length)
    stream.destroy()
    expect(budget.unsent).toBe(0)
  })

  test('so many of them together have the same limit as others', () => {
    const budget = new TunnelBudget(CONNECTOR_LIMITS)
    const command = `*1\r\n$900000\r\n${'x'.repeat(900_000)}\r\n`
    const streams: TunnelStream[] = []
    for (let i = 0; i < 20; i += 1) {
      const { open, data } = setup({}, budget, `organization-${i}`)
      const { stream } = open()
      stream.write(command)
      if (!stream.destroyed) data(stream, '+OK\r\n')
      streams.push(stream)
    }
    const alive = streams.filter(({ destroyed }) => !destroyed)
    expect(alive.length).toBeGreaterThan(0)
    expect(alive.length * command.length).toBeLessThanOrEqual(CONNECTOR_LIMITS.unsentTotal)
  })

  test('returns credit only for what the reader took', async () => {
    const { sent, closes, open, data } = setup()
    const { stream } = open()
    const windows = () => sent.filter(({ type }) => type === FrameType.Window).length
    stream.write(PING)
    const total = 4 * STREAM_WINDOW_BYTES
    data(stream, `$${total}\r\n`)
    const chunk = 'x'.repeat(16 * 1024)
    for (let i = 0; i < 15; i += 1) data(stream, chunk)
    await tick()
    expect(windows()).toBe(0)
    expect(stream.heldCost).toBeGreaterThan(15 * 16 * 1024)

    stream.resume()
    await tick()
    expect(windows()).toBeGreaterThan(0)
    stream.pause()
    // A connector that ignores the limit is cut off.
    for (let i = 0; i < 30; i += 1) data(stream, 'x'.repeat(10_000))
    expect(closes).toEqual([SocketClose.ProtocolError])
  })

  test('small commands that wait for credit count for the memory they take', async () => {
    const { open, budget } = setup({ unsentPerStream: 1_000_000 })
    const { stream, errors } = open()
    stream.write(
      Buffer.from(`*1\r\n$${STREAM_WINDOW_BYTES}\r\n${'x'.repeat(STREAM_WINDOW_BYTES)}\r\n`)
    )
    for (let i = 0; i < 1_000; i += 1) stream.write(PING)
    expect(budget.unsent).toBeGreaterThan(1_000 * 220)
    for (let i = 0; i < 4_000 && !stream.destroyed; i += 1) stream.write(PING)
    await tick()
    expect(errors.length).toBe(1)
    expect(budget.unsent).toBe(0)
  })

  test('unsent commands of one organization do not end the stream of another', () => {
    const budget = new TunnelBudget({ ...CONNECTOR_LIMITS, unsentTotal: 3_500_000 })
    const command = (size: number) => Buffer.from(`*1\r\n$${size}\r\n${'x'.repeat(size)}\r\n`)
    const start = (organization: string, size: number) => {
      const { stream } = setup({}, budget, organization).open()
      stream.write(command(STREAM_WINDOW_BYTES + size))
      return stream
    }
    const hoard = Array.from({ length: 9 }, () => start('hoarder', 100_000))
    const honest = start('other', 150_000)
    expect(honest.destroyed).toBe(false)
    expect(hoard.filter(({ destroyed }) => destroyed).length).toBe(1)
  })

  test('a socket that stops sending is closed', () => {
    const { socket, closes, open } = setup()
    const { stream } = open()
    socket.buffered = CONNECTOR_LIMITS.unsentPerSocket + 1
    stream.write(PING)
    // Cut off: a polite close would wait for the queue.
    expect(closes).toEqual([-1])
    expect(stream.destroyed).toBe(true)
  })

  test('what WebSockets have not sent counts towards the shared limit', () => {
    const budget = new TunnelBudget({ ...CONNECTOR_LIMITS, unsentTotal: 1_000_000 })
    const [slow, slower, fine] = [setup({}, budget), setup({}, budget), setup({}, budget)]
    const streams = [slow, slower, fine].map(({ open }) => open().stream)
    slow.socket.buffered = 400_000
    slower.socket.buffered = 500_000
    streams[0]?.write(PING)
    streams[1]?.write(PING)
    expect(budget.unsent).toBe(900_000 + 2 * PING.length)
    slow.socket.buffered = 600_000
    streams[0]?.write(PING)
    expect([slow, slower, fine].map(({ closes }) => closes)).toEqual([[-1], [], []])
    expect(budget.unsent).toBe(500_000 + PING.length)
    slower.socket.buffered = 0
    slower.session.trackQueued()
    expect(budget.unsent).toBe(PING.length)
  })
})
