/**
 * Wire format between Durabull and the connector, version 1. See docs/adr/0003.
 * One binary WebSocket message is one frame: type (1 byte), stream id (4 bytes), payload.
 */
export const PROTOCOL_VERSION = 1
export const CONNECT_PATH = '/api/connector/v1/connect'

export const HEADER_PROTOCOL = 'x-durabull-connector-protocol'
export const HEADER_AGENT_VERSION = 'x-durabull-connector-version'
/** Comma-separated ids of the instances the connector already has a socket to. */
export const HEADER_HAVE = 'x-durabull-connector-have'

export const FRAME_HEADER_BYTES = 5
export const MAX_PAYLOAD_BYTES = 32 * 1024
export const MAX_FRAME_BYTES = FRAME_HEADER_BYTES + MAX_PAYLOAD_BYTES
/** Credit each direction of a stream starts with, and the most it can ever have. */
export const STREAM_WINDOW_BYTES = 256 * 1024
/** Return credit in pieces of at least this size, so small replies do not cost a frame each. */
export const WINDOW_UPDATE_BYTES = STREAM_WINDOW_BYTES / 4

export const FrameType = {
  Open: 1,
  Opened: 2,
  Data: 3,
  Window: 4,
  Close: 5,
  Welcome: 6,
  Peers: 7,
  Drain: 8,
} as const
export type FrameType = (typeof FrameType)[keyof typeof FrameType]

/** Why a stream ended. Numbers only, so neither side can put text into the other's logs. */
export const CloseReason = {
  Normal: 0,
  RedisUnreachable: 1,
  RedisAuthFailed: 2,
  RedisTimeout: 3,
  RedisRefused: 4,
  LimitReached: 5,
} as const
export type CloseReason = (typeof CloseReason)[keyof typeof CloseReason]

/** WebSocket close codes Durabull uses. */
export const SocketClose = {
  Restart: 1012,
  ProtocolError: 4000,
  TokenRevoked: 4001,
  ConnectionUnavailable: 4003,
  Replaced: 4008,
  Overloaded: 4009,
  Full: 4010,
} as const

export interface Frame {
  type: FrameType
  stream: number
  payload: Buffer
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProtocolError'
  }
}

const EMPTY = Buffer.alloc(0)

export function encodeFrame(type: FrameType, stream: number, payload: Uint8Array = EMPTY): Buffer {
  if (payload.length > MAX_PAYLOAD_BYTES) throw new ProtocolError('Payload too large')
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length)
  frame[0] = type
  frame.writeUInt32BE(stream, 1)
  frame.set(payload, FRAME_HEADER_BYTES)
  return frame
}

export function encodeWindow(stream: number, bytes: number): Buffer {
  const payload = Buffer.allocUnsafe(4)
  payload.writeUInt32BE(bytes)
  return encodeFrame(FrameType.Window, stream, payload)
}

export function encodeClose(stream: number, reason: CloseReason): Buffer {
  return encodeFrame(FrameType.Close, stream, Uint8Array.of(reason))
}

export function encodeJson(type: 6 | 7, value: unknown): Buffer {
  return encodeFrame(type, 0, Buffer.from(JSON.stringify(value)))
}

/** Checks everything that does not depend on the state of a stream. Throws ProtocolError. */
export function decodeFrame(message: Buffer): Frame {
  if (message.length < FRAME_HEADER_BYTES) throw new ProtocolError('Frame too short')
  if (message.length > MAX_FRAME_BYTES) throw new ProtocolError('Frame too large')
  const type = message[0] as FrameType
  const stream = message.readUInt32BE(1)
  const payload = message.subarray(FRAME_HEADER_BYTES)
  switch (type) {
    case FrameType.Open:
    case FrameType.Opened:
      expect(stream !== 0 && payload.length === 0)
      break
    case FrameType.Data:
      expect(stream !== 0 && payload.length > 0)
      break
    case FrameType.Window:
      expect(stream !== 0 && payload.length === 4)
      expect(payload.readUInt32BE(0) > 0 && payload.readUInt32BE(0) <= STREAM_WINDOW_BYTES)
      break
    case FrameType.Close:
      expect(stream !== 0 && payload.length === 1)
      break
    case FrameType.Welcome:
    case FrameType.Peers:
      expect(stream === 0 && payload.length > 0)
      break
    case FrameType.Drain:
      expect(stream === 0 && payload.length === 0)
      break
    default:
      throw new ProtocolError('Unknown frame type')
  }
  return { type, stream, payload }
}

function expect(condition: boolean): void {
  if (!condition) throw new ProtocolError('Malformed frame')
}

const TOKEN_PATTERN =
  /^dbrc_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_([A-Za-z0-9_-]{43})$/

/** `dbrc_<connection id>_<256 random bits>`. The id only says which hash to compare with. */
export function parseConnectorToken(
  token: string
): { connectionId: string; secret: string } | null {
  const match = TOKEN_PATTERN.exec(token)
  return match?.[1] && match[2] ? { connectionId: match[1], secret: match[2] } : null
}

export function formatConnectorToken(connectionId: string, secret: string): string {
  return `dbrc_${connectionId}_${secret}`
}
