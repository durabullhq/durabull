import { FRAME_HEADER_BYTES, MAX_PAYLOAD_BYTES } from '@durabull/redis-connector/protocol'

const MiB = 1024 * 1024

/** The process has 512 MB for everything, so each of these is a hard stop. See docs/adr/0003. */
export const CONNECTOR_LIMITS = {
  /** When these are full, the organization with the most gives way, see fairShare. */
  sessions: 400,
  streams: 128,
  /** So many of each an organization keeps whatever others have: one stream for pages and one for alerts. */
  keptPerOrganization: 2,
  sessionsPerConnection: 4,
  streamsPerSession: 8,
  /**
   * When all streams are taken, one without a command gives way, the one that was idle for longest first.
   * The next request opens it again. The time is for requests that send several commands.
   */
  idleMs: 500,
  /** So does one whose command got no data for this long, and its organization is last in the line then. */
  stuckMs: 5_000,
  /** How long a socket may take to answer a ping when the same connector asks for a new one. */
  probeMs: 3_000,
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
  /**
   * After so much of it the engine is told to collect. By itself it waits until there is as much garbage as
   * the application has live data, which does not fit.
   */
  collectAfter: 16 * MiB,
  /**
   * Replies above these sizes take turns, one at a time in the process, so that they cannot add up to
   * more than there is. Every stream may hold the first, as much as its window. Only what it holds beyond
   * that counts for the other two: together 1 MiB for one reply of an organization. heldTotal is the
   * hard stop for all of it.
   */
  alwaysHeld: MiB / 4,
  heldWithoutTurn: (3 * MiB) / 4,
  heldWithoutTurnTotal: 4 * MiB,
  /** While others wait, a reply that takes up their room must arrive at 2 Mbit/s. */
  minBytesPerMs: 250,
  /** How far it may fall behind that, and how long others wait before it matters. */
  patienceMs: 3_000,
  /** Cloudflare gives up on a request after 100 s. */
  turnWaitMs: 80_000,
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
