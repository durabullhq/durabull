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
  replyCost: 16 * MiB,
  /** Bytes on the wire. As buffers and decoded text they take several times as much. */
  heldPerStream: 24 * MiB,
  heldTotal: 32 * MiB,
  /**
   * What all connectors together may deliver. A finished reply is garbage that still takes memory, and
   * half a CPU cannot collect it as fast as a fast connector can send.
   */
  replyRate: { capacity: 16 * MiB, refillPerSecond: 32 * MiB },
  /** What an organization gets even while others use up all of that. */
  replyShare: { capacity: 1 * MiB, refillPerSecond: MiB / 4 },
  /** Over a limit, streams whose replies have been arriving for longer than this go first. */
  slowReplyMs: 30_000,
  /** An organization that went over a limit gets no new stream for this long. */
  pauseMs: 5_000,
  /** For all sockets of an organization. Useful frames count an eighth, see TunnelBudget. */
  frames: { capacity: 5_000, refillPerSecond: 1_000 },
  silenceSeconds: 60,
  stallMs: 60_000,
  /** For all replies to commands sent together, so 16 MiB need 0.45 Mbit/s and 1 MiB 28 kbit/s. */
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
