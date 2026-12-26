import { FRAME_HEADER_BYTES, MAX_PAYLOAD_BYTES } from '@durabull/redis-connector/protocol'

const MiB = 1024 * 1024

/** The process has 512 MB for everything, so each of these is a hard stop. See docs/adr/0003. */
export const CONNECTOR_LIMITS = {
  sessions: 1_000,
  sessionsPerConnection: 4,
  streamsPerSession: 8,
  frameBytes: FRAME_HEADER_BYTES + MAX_PAYLOAD_BYTES,
  /** Commands waiting for credit; in total also what WebSockets have not sent yet. */
  unsentPerStream: 8 * MiB,
  unsentPerSocket: 8 * MiB,
  unsentTotal: 32 * MiB,
  replyCost: 32 * MiB,
  /** Bytes on the wire. As buffers and decoded text they take up to three times as much. */
  heldPerStream: 48 * MiB,
  heldTotal: 64 * MiB,
  frames: { capacity: 50_000, refillPerSecond: 5_000 },
  silenceSeconds: 60,
  stallMs: 60_000,
  /** For all replies to commands sent together, so 32 MiB need 0.9 Mbit/s and 1 MiB 28 kbit/s. */
  replyMs: 300_000,
  openMs: 15_000,
  /** Requests waiting for a connector that is expected back. */
  waiters: 200,
  waitMs: 5_000,
  /** After losing its socket, a connector is expected back for this long. */
  graceMs: 15_000,
  /** A new process expects every connector for this long. */
  startupGraceMs: 90_000,
}

export type ConnectorLimits = typeof CONNECTOR_LIMITS
