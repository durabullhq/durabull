import { describe, expect, test } from 'bun:test'
import {
  CloseReason,
  decodeFrame,
  encodeClose,
  encodeFrame,
  encodeWindow,
  FRAME_HEADER_BYTES,
  FrameType,
  formatConnectorToken,
  MAX_FRAME_BYTES,
  MAX_PAYLOAD_BYTES,
  ProtocolError,
  parseConnectorToken,
  STREAM_WINDOW_BYTES,
} from './protocol'

/** Repeatable, so a failure can be looked at again. */
function random(seed: number) {
  let state = seed
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff
    return (state >>> 12) % below
  }
}

describe('frames', () => {
  test('survive a round trip', () => {
    const payload = Buffer.from('*1\r\n$4\r\nPING\r\n')
    const frame = decodeFrame(encodeFrame(FrameType.Data, 0xfffffffe, payload))
    expect(frame.type).toBe(FrameType.Data)
    expect(frame.stream).toBe(0xfffffffe)
    expect(frame.payload.equals(payload)).toBe(true)
    expect(decodeFrame(encodeWindow(3, 70_000)).payload.readUInt32BE(0)).toBe(70_000)
    expect(decodeFrame(encodeClose(3, CloseReason.RedisAuthFailed)).payload[0]).toBe(2)
  })

  test('have a largest size on both ends', () => {
    expect(encodeFrame(FrameType.Data, 1, Buffer.alloc(MAX_PAYLOAD_BYTES)).length).toBe(
      MAX_FRAME_BYTES
    )
    expect(() => encodeFrame(FrameType.Data, 1, Buffer.alloc(MAX_PAYLOAD_BYTES + 1))).toThrow(
      ProtocolError
    )
    expect(() => decodeFrame(Buffer.alloc(MAX_FRAME_BYTES + 1, 3))).toThrow(ProtocolError)
  })

  const malformed: Array<[string, Buffer]> = [
    ['nothing', Buffer.alloc(0)],
    ['half a header', Buffer.from([3, 0, 0])],
    ['type 0', encodeFrame(0 as 1, 1)],
    ['an unknown type', encodeFrame(99 as 1, 1)],
    ['OPEN that carries something, such as an address', encodeFrame(1, 1, Buffer.from('evil:22'))],
    ['OPEN of stream 0', encodeFrame(1, 0)],
    ['empty DATA', encodeFrame(3, 1)],
    ['DATA on stream 0', encodeFrame(3, 0, Buffer.from('x'))],
    ['short WINDOW', encodeFrame(4, 1, Buffer.alloc(3))],
    ['WINDOW of nothing', encodeWindow(1, 0)],
    ['WINDOW over the limit', encodeWindow(1, STREAM_WINDOW_BYTES + 1)],
    ['CLOSE without a reason', encodeFrame(5, 1)],
    ['WELCOME on a stream', encodeFrame(6, 1, Buffer.from('{}'))],
    ['DRAIN with a payload', encodeFrame(8, 0, Buffer.from('x'))],
  ]
  test.each(malformed)('%s is refused', (_name, frame) => {
    expect(() => decodeFrame(frame)).toThrow(ProtocolError)
  })

  test('random bytes only ever give a valid frame or a ProtocolError', () => {
    const next = random(42)
    let valid = 0
    for (let round = 0; round < 50_000; round += 1) {
      const bytes = Buffer.alloc(next(24))
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = next(i === 0 ? 12 : 256)
      try {
        const frame = decodeFrame(bytes)
        valid += 1
        expect(frame.payload.length).toBe(bytes.length - FRAME_HEADER_BYTES)
      } catch (error) {
        expect(error).toBeInstanceOf(ProtocolError)
      }
    }
    expect(valid).toBeGreaterThan(1_000)
  })
})

describe('tokens', () => {
  const id = '01890a5d-ac96-774b-bcce-b302099a8057'
  const secret = 'a'.repeat(43)

  test('name the connection they belong to', () => {
    expect(parseConnectorToken(formatConnectorToken(id, secret))).toEqual({
      connectionId: id,
      secret,
    })
  })

  test.each([
    '',
    'dbrc_',
    `dbrc_${id}_short`,
    `dbrc_${id}_${secret}a`,
    `dbrc_${id.toUpperCase()}_${secret}`,
    ` dbrc_${id}_${secret}`,
    `dbrc_${id}_${secret}\n`,
    `dbrc_${id}' OR 1=1_${secret}`,
  ])('%p is not one', (token) => {
    expect(parseConnectorToken(token)).toBeNull()
  })
})
