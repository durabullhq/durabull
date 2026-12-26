import { describe, expect, test } from 'bun:test'
import { ELEMENT_COST, ERROR_COST, RespScanner, StreamAbortError } from './resp-scanner'

const SAMPLE = [
  '+OK\r\n',
  ':42\r\n',
  '$-1\r\n',
  '*-1\r\n',
  '*0\r\n',
  '$0\r\n\r\n',
  '$7\r\n\r\n*9\r\n$\r\n',
  '-ERR nope\r\n',
  '*3\r\n*2\r\n$1\r\na\r\n:1\r\n*0\r\n$4\r\nabcd\r\n',
]

describe('RESP scanner', () => {
  test('counts the same replies however the bytes are cut', () => {
    const bytes = Buffer.from(SAMPLE.join(''))
    for (let size = 1; size <= bytes.length; size += 1) {
      const scanner = new RespScanner(100_000)
      for (let at = 0; at < bytes.length; at += size) scanner.push(bytes.subarray(at, at + size))
      expect(scanner.completed).toBe(SAMPLE.length)
    }
  })

  test('agrees with the parser ioredis uses', () => {
    const Parser = require(
      require.resolve('redis-parser', { paths: [require.resolve('ioredis')] })
    ) as new (
      options: Record<string, unknown>
    ) => { execute(data: Buffer): void }
    let seed = 7
    const next = (below: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff
      return (seed >>> 12) % below
    }
    const value = (depth: number): string => {
      const kind = next(depth > 3 ? 4 : 6)
      if (kind === 0) return '+OK\r\n'
      if (kind === 1) return `:${next(1_000)}\r\n`
      if (kind === 2) return '$-1\r\n'
      if (kind === 3) {
        const text = '\r\n*$x'.repeat(next(5))
        return `$${text.length}\r\n${text}\r\n`
      }
      const count = next(5)
      return `*${count}\r\n${Array.from({ length: count }, () => value(depth + 1)).join('')}`
    }
    for (let round = 0; round < 500; round += 1) {
      let parsed = 0
      const count = () => {
        parsed += 1
      }
      const parser = new Parser({ returnReply: count, returnError: count, returnFatalError: count })
      const scanner = new RespScanner(1_000_000)
      const bytes = Buffer.from(Array.from({ length: 1 + next(4) }, () => value(0)).join(''))
      for (let at = 0; at < bytes.length; ) {
        const size = 1 + next(12)
        parser.execute(Buffer.from(bytes.subarray(at, at + size)))
        scanner.push(bytes.subarray(at, at + size))
        at += size
        expect(scanner.completed).toBe(parsed)
      }
    }
  })

  test.each([
    ['HTTP/1.1 200 OK\r\n'],
    ['\r\n'],
    ['+OK\rX'],
    ['$abc\r\n'],
    ['$-2\r\n'],
    ['*99999999999\r\n'],
    ['$1e3\r\n'],
    [`+${'x'.repeat(70_000)}`],
    ['*1\r\n'.repeat(40)],
  ])('refuses %p', (bytes) => {
    expect(() => new RespScanner(1_000_000).push(Buffer.from(bytes))).toThrow(StreamAbortError)
  })

  test('charges an error for the object it becomes', () => {
    const scanner = new RespScanner(Number.POSITIVE_INFINITY)
    scanner.push(Buffer.from(`*1000\r\n${'-E\r\n'.repeat(1_000)}`))
    expect(scanner.totalCost).toBeGreaterThan(1_000 * (ERROR_COST + ELEMENT_COST))
    // One megabyte on the wire would take more than 150 MB.
    const attack = Buffer.from(`*250000\r\n${'-E\r\n'.repeat(250_000)}`)
    expect(() => new RespScanner(48 * 1024 * 1024).push(attack)).toThrow('too large')
  })

  test('charges for the size of the pieces, but not for pieces of a normal size', () => {
    const size = 20 * 1024 * 1024
    const pieces = (piece: number) => {
      const scanner = new RespScanner(32 * 1024 * 1024)
      const head = Buffer.from(`$${size}\r\n`)
      scanner.push(head)
      const body = Buffer.alloc(piece, 'x')
      for (let left = size; left > 0; left -= piece) scanner.push(body.subarray(0, left))
      scanner.push(Buffer.from('\r\n'))
      return scanner
    }
    // One TCP segment, one TLS record, one full frame.
    for (const piece of [536, 1_448, 16_384, 32_768]) {
      expect(pieces(piece).totalCost).toBeLessThan(size + 2_000)
    }
    expect(() => pieces(64)).toThrow('too large')
  })

  test('charges a line for being copied and searched again with every piece', () => {
    const scanner = new RespScanner(32 * 1024 * 1024)
    let sent = 0
    expect(() => {
      scanner.push(Buffer.from('+'))
      for (; sent < 60_000; sent += 1) scanner.push(Buffer.from('x'))
    }).toThrow('too large')
    // The parser went over the sum of 1 to n bytes.
    expect((sent * sent) / 2).toBeLessThan(32 * 1024 * 1024)
    // The longest line in ordinary segments is fine.
    const line = Buffer.from(`+${'x'.repeat(65_000)}\r\n`)
    const ordinary = new RespScanner(32 * 1024 * 1024)
    for (let at = 0; at < line.length; at += 1_448) ordinary.push(line.subarray(at, at + 1_448))
    expect(ordinary.completed).toBe(1)
  })

  test('starts every reply from zero', () => {
    const scanner = new RespScanner(1_000)
    for (let i = 0; i < 10; i += 1) {
      scanner.push(Buffer.from(`$900\r\n${'x'.repeat(900)}\r\n`))
      expect(scanner.cost).toBe(0)
    }
  })

  // Types of RESP3 (maps, sets, attributes, big numbers, ...), which nobody asks Redis for.
  test.each([...'%~|(,#_!=>;.'])('refuses the type %p', (type) => {
    expect(() => new RespScanner(1_000_000).push(Buffer.from(`${type}1\r\n`))).toThrow('Malformed')
  })

  test('refuses by the announced size, before the data arrives', () => {
    expect(() => new RespScanner(1_000).push(Buffer.from('$1001\r\n'))).toThrow('too large')
    // Tiny elements cost far more memory than bytes, and the array is allocated up front.
    const elements = Math.ceil(1_000_000 / ELEMENT_COST)
    expect(() => new RespScanner(1_000_000).push(Buffer.from(`*${elements}\r\n`))).toThrow(
      'too large'
    )
    const scanner = new RespScanner(1_000)
    for (let i = 0; i < 100; i += 1) scanner.push(Buffer.from('$500\r\n'.padEnd(508, 'x')))
    expect(scanner.completed).toBe(100)
  })
})
