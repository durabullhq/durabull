import { createHash } from 'node:crypto'
import {
  encodeQueueHistoryEntry,
  QUEUE_HISTORY_SAMPLE_MINUTES,
  type QueueHistoryEntry,
  queueHistoryKey,
  queueHistoryRepository,
  queueHistorySource,
  type RedisConnection,
  redisDiscoveredQueueRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import type { Redis } from 'ioredis'
import { backgroundFence, mayContinueBackgroundWork } from './background-tasks'
import { toRedisConnectionOptions } from './connection-options'
import { noteReached, noteUnreachable } from './connection-outages'
import {
  isReadable,
  parseQueueReading,
  QUEUE_READING_SCRIPT,
  type QueueReading,
  toHistoryEntry,
} from './queue-history-reading'
import { getRedis, RedisUnavailableError } from './redis'

/**
 * Five minutes: enough points for a day's chart (288), a fifth of the traffic of sampling with
 * every poll, and short enough that a new connection shows something while its owner still looks.
 */
export const QUEUE_HISTORY_INTERVAL_MS = QUEUE_HISTORY_SAMPLE_MINUTES * 60_000
/** Queues per connection. Beyond it, the first ones in byte order of their names are sampled. */
export const MAX_SAMPLED_QUEUES = 2_000
/**
 * One script call blocks the customer's Redis for less than a millisecond with this many, or two to
 * three if the options of every waiting job are large and delayed.
 */
const QUEUES_PER_SCRIPT = 25
/** Between two round trips the deadline and the job lease are checked. */
const SCRIPTS_PER_ROUND_TRIP = 10
/** Includes connecting. A sample that takes longer is left out, so totals never dip by accident. */
const TIME_BUDGET_MS = 5_000
/** A Redis that is too slow twice in a row is asked for fewer queues, but not for less than this. */
const MIN_SAMPLED_QUEUES = QUEUES_PER_SCRIPT * SCRIPTS_PER_ROUND_TRIP
/** Counters are compared over at most this time. After a longer pause, the chart shows a gap. */
const MAX_COUNTED_MS = 3 * QUEUE_HISTORY_INTERVAL_MS

const SCRIPT_SHA = createHash('sha1').update(QUEUE_READING_SCRIPT).digest('hex')

/** `at` is Redis' own clock, from which the next reading counts the jobs that finished. */
type TimedReading = QueueReading & { at: number }

interface ConnectionState {
  /** Counters of another Redis or prefix must never be compared with these. */
  source: string
  slot: number
  readAt: number
  readings: Map<string, TimedReading>
  /** Cluster proxies refuse scripts whose keys belong to different slots, ACLs forbidden keys. */
  oneQueuePerScript: boolean
  /** Lowered while Redis is too slow for all queues. */
  queueLimit: number
  /** Samples in a row that ran out of time. */
  timeouts: number
}

const states = new Map<string, ConnectionState>()

export function isQueueHistoryEnabled(): boolean {
  return env.DURABULL_QUEUE_HISTORY_ENABLED !== false
}

/** Every connection has its own offset, so they do not all sample in the same minute. */
function slotOf(connectionId: string, now: number): number {
  const offset =
    createHash('sha256').update(connectionId).digest().readUInt32BE(0) % QUEUE_HISTORY_INTERVAL_MS
  return Math.floor((now - offset) / QUEUE_HISTORY_INTERVAL_MS)
}

export function isQueueHistoryDue(connectionId: string, now = Date.now()): boolean {
  return isQueueHistoryEnabled() && states.get(connectionId)?.slot !== slotOf(connectionId, now)
}

/** What the health probe leaves behind, so that sampling needs no connection of its own. */
export interface QueueHistoryProbe {
  /** Set only when a sample is due; whoever opens a client then leaves closing it to the sampler. */
  connection?: RedisConnection
  redis?: Redis
  /** The client belongs to the connection's queues and stays open. */
  shared?: boolean
  /** The probe could not reach Redis, so there is no point in trying again. */
  unreachable?: boolean
}

/**
 * Stores one sample of a connection's queues. Runs after its alerts were evaluated, never throws
 * and takes at most a few seconds, so neither a slow Redis nor a failure here affects alerting.
 */
export async function sampleQueueHistory(probe: QueueHistoryProbe): Promise<void> {
  const { connection } = probe
  let { redis } = probe
  try {
    if (!connection || probe.unreachable || !mayContinueBackgroundWork()) return
    const now = Date.now()
    const slot = slotOf(connection.id, now)
    const source = queueHistorySource(connection.url, connection.prefix)
    let state = states.get(connection.id)
    if (state?.source !== source) state = undefined
    if (state?.slot === slot) return
    forgetIdleStates(now)
    // Also after a failure: one missing point costs less than a retry with every poll.
    states.set(connection.id, {
      source,
      slot,
      readAt: state?.readAt ?? 0,
      readings: state?.readings ?? new Map(),
      oneQueuePerScript: state?.oneQueuePerScript ?? false,
      queueLimit: state?.queueLimit ?? MAX_SAMPLED_QUEUES,
      timeouts: state?.timeouts ?? 0,
    })

    const limit = state?.queueLimit ?? MAX_SAMPLED_QUEUES
    const names = await queueHistoryRepository.listQueueNames(connection.id, limit + 1)
    if (names.length === 0) return
    const queueCount =
      names.length > limit
        ? await redisDiscoveredQueueRepository.countByConnection(connection.id)
        : names.length

    const deadline = Date.now() + TIME_BUDGET_MS
    if (!redis) {
      redis = await connectInTime(connection, deadline)
      noteReached(connection.id)
    }
    await sampleQueues(connection, redis, names.slice(0, limit), {
      deadline,
      queueCount,
      previous: state && now - state.readAt <= MAX_COUNTED_MS ? state : null,
      slot,
    })
  } catch (error) {
    // The Redis client reports an unreachable Redis itself, once instead of with every sample.
    if (error instanceof RedisUnavailableError) {
      noteUnreachable(error.connectionId, error)
      return
    }
    console.error(
      `[queue-history] Sample failed for ${connection?.id}:`,
      // Only the message: a refused command carries its arguments.
      error instanceof Error ? error.message : 'unknown error'
    )
  } finally {
    if (!probe.shared) redis?.disconnect(false)
  }
}

async function connectInTime(connection: RedisConnection, deadline: number): Promise<Redis> {
  const connecting = getRedis(
    connection.id,
    connection.url,
    connection.name,
    { ...toRedisConnectionOptions(connection.allowSelfSignedCerts), background: true },
    { cache: false }
  )
  try {
    return await withinTime(connecting, deadline - Date.now())
  } catch (error) {
    // A client that arrives after all has no other owner.
    connecting.then(
      (late) => late.disconnect(false),
      () => {}
    )
    throw error
  }
}

async function sampleQueues(
  connection: RedisConnection,
  redis: Redis,
  names: string[],
  options: {
    queueCount: number
    previous: ConnectionState | null
    slot: number
    deadline: number
  }
): Promise<void> {
  const { previous, deadline } = options
  const state = states.get(connection.id)
  if (!state) return
  const startedAt = Date.now()
  const keys = names.map(queueHistoryKey)
  /** Null: the queue does not exist. Undefined: its keys could not be read. */
  const readings: Array<TimedReading | null | undefined> = []
  let answered = false
  let lastError: Error | null = null

  while (readings.length < names.length) {
    const batchSize = state.oneQueuePerScript ? 1 : QUEUES_PER_SCRIPT
    const start = readings.length
    if (!mayContinueBackgroundWork()) return
    const end = Math.min(names.length, start + QUEUES_PER_SCRIPT * SCRIPTS_PER_ROUND_TRIP)
    const batches: ScriptBatch[] = []
    for (let from = start; from < end; from += batchSize) {
      const to = Math.min(end, from + batchSize)
      const before = keys.slice(from, to).map((key) => previous?.readings.get(key)?.at)
      // Usually one time for all. A queue without a reading is not counted, so any will do.
      const usual = before.find((at) => at !== undefined) ?? 0
      const since = before.map((at) => at ?? usual)
      batches.push({
        names: names.slice(from, to),
        since: since.every((at) => at === usual) ? [usual] : since,
      })
    }
    let replies: ScriptReply[]
    try {
      replies = await withinTime(
        runScripts(redis, connection.prefix, batches),
        deadline - Date.now()
      )
    } catch (error) {
      if (error instanceof SampleTimeoutError) askForLess(state, start)
      throw error
    }
    const refused = replies.some(([error]) => isKeyRefusal(error))
    if (refused && !state.oneQueuePerScript) {
      state.oneQueuePerScript = true
      continue
    }
    // Loading, busy, out of memory: whatever the rest says, the totals would be wrong.
    const failure = replies.find(([error]) => error && !isKeyRefusal(error))?.[0]
    if (failure) {
      if (isPermissionError(failure)) await recordNothingRead(connection, state, options)
      throw failure
    }
    replies.forEach(([error, reply], index) => {
      const [time, ...lines] = Array.isArray(reply) ? reply : []
      if (error) lastError = error
      else answered = true
      batches[index]?.names.forEach((_, queue) => {
        const reading = parseQueueReading(lines[queue])
        if (reading) readings.push({ ...reading, at: Number(time) })
        else readings.push(isReadable(lines[queue]) ? null : undefined)
      })
    })
  }
  // Nothing at all could be read: that is a gap, not a connection full of missing queues.
  if (!answered || readings.every((reading) => reading === undefined)) {
    await recordNothingRead(connection, state, options)
    throw lastError ?? new Error('Redis refused to read every queue')
  }

  const readAt = Date.now()
  state.timeouts = 0
  if (state.queueLimit < MAX_SAMPLED_QUEUES && readAt - startedAt < TIME_BUDGET_MS / 4) {
    state.queueLimit = Math.min(MAX_SAMPLED_QUEUES, state.queueLimit * 2)
  }
  const elapsedMs = previous ? readAt - previous.readAt : 0
  const countedSeconds = previous ? Math.max(1, Math.round(elapsedMs / 1000)) : 0
  const totals = new SampleTotals()
  const queues: Record<string, string> = {}
  const current = new Map<string, TimedReading>()
  readings.forEach((reading, index) => {
    const key = keys[index]
    let entry: QueueHistoryEntry | null = null
    if (reading) {
      current.set(key, reading)
      const before = previous ? previous.readings.get(key) : null
      entry = toHistoryEntry(reading, before, countedSeconds)
      totals.add(entry)
    } else if (reading === undefined) {
      totals.addUnreadable()
    }
    const encoded = encodeQueueHistoryEntry(entry)
    if (encoded !== '') queues[key] = encoded
  })

  Object.assign(state, { readAt, readings: current })
  await queueHistoryRepository.record(
    {
      connectionId: connection.id,
      capturedAt: new Date(options.slot * QUEUE_HISTORY_INTERVAL_MS),
      source: state.source,
      countedSeconds,
      queueCount: options.queueCount,
      // Queues that could not be read are missing from the totals, and the page says so.
      sampledQueues: readings.filter((reading) => reading !== undefined).length,
      sampledThrough: names.length < options.queueCount ? (names.at(-1) ?? null) : null,
      ...totals.toColumns(countedSeconds),
      queues,
    },
    backgroundFence()
  )
}

/**
 * A row that says "Redis did not let us", so that the page can give the reason instead of waiting
 * for a first sample. It holds no numbers, and "" as the last queue read keeps readers from taking
 * the queues it does not mention for idle ones.
 */
async function recordNothingRead(
  connection: RedisConnection,
  state: ConnectionState,
  options: { queueCount: number; slot: number }
): Promise<void> {
  await queueHistoryRepository.record(
    {
      connectionId: connection.id,
      capturedAt: new Date(options.slot * QUEUE_HISTORY_INTERVAL_MS),
      source: state.source,
      queueCount: options.queueCount,
      sampledQueues: 0,
      sampledThrough: '',
      waiting: 0,
      delayed: 0,
      active: 0,
      failed: 0,
      queues: {},
    },
    backgroundFence()
  )
}

class SampleTotals {
  private readonly sums = { waiting: 0, delayed: 0, active: 0, failed: 0 }
  private readonly counts = { added: 0, completed: 0, failures: 0 }
  /** Queues that make a total too small, apart from new ones, which nobody misses. */
  private readonly unknown = { added: 0, completed: 0, failures: 0 }
  private readonly missing = { added: false, completed: false, failures: false }
  private oldest: number | null = null

  add(entry: QueueHistoryEntry): void {
    for (const key of ['waiting', 'delayed', 'active', 'failed'] as const) {
      this.sums[key] += entry[key]
    }
    for (const key of ['added', 'completed', 'failures'] as const) {
      this.counts[key] += entry[key]
      const missing = entry[`${key}Unknown`] > 0
      if (missing) this.missing[key] = true
      const understated = key !== 'added' && entry.gap === 'incomplete'
      if ((missing && entry.gap !== 'baseline') || understated) this.unknown[key] += 1
    }
    if (entry.oldestWaitingSeconds !== null) {
      this.oldest = Math.max(this.oldest ?? 0, entry.oldestWaitingSeconds)
    }
  }

  addUnreadable(): void {
    for (const key of ['added', 'completed', 'failures'] as const) {
      this.missing[key] = true
      this.unknown[key] += 1
    }
  }

  toColumns(countedSeconds: number) {
    // "0 completed" next to a queue that could not be counted would read as "nothing happened".
    const total = (key: 'added' | 'completed' | 'failures') =>
      countedSeconds === 0 || (this.counts[key] === 0 && this.missing[key])
        ? null
        : this.counts[key]
    const seconds = (count: number | null) => (count === null ? 0 : countedSeconds)
    const [added, completed, failures] = [total('added'), total('completed'), total('failures')]
    return {
      ...this.sums,
      oldestWaitingSeconds: this.oldest,
      added,
      completed,
      failures,
      addedSeconds: seconds(added),
      completedSeconds: seconds(completed),
      failuresSeconds: seconds(failures),
      addedUnknownQueues: this.unknown.added,
      completedUnknownQueues: this.unknown.completed,
      failuresUnknownQueues: this.unknown.failures,
    }
  }
}

interface ScriptBatch {
  names: string[]
  /** One time for all of the names, or one for each. */
  since: number[]
}

type ScriptReply = [error: Error | null, result: unknown]

async function runScripts(
  redis: Redis,
  prefix: string,
  batches: ScriptBatch[]
): Promise<ScriptReply[]> {
  const run = async (selected: ScriptBatch[], command: 'evalsha' | 'eval') => {
    const pipeline = redis.pipeline()
    for (const { names, since } of selected) {
      const keys = names.map((name) => `${prefix}:${name}:`)
      const times = [Date.now(), ...since]
      if (command === 'evalsha') pipeline.evalsha(SCRIPT_SHA, keys.length, ...keys, ...times)
      else pipeline.eval(QUEUE_READING_SCRIPT, keys.length, ...keys, ...times)
    }
    return ((await pipeline.exec()) ?? []) as ScriptReply[]
  }
  const replies = await run(batches, 'evalsha')
  const unknown = replies.flatMap(([error], index) =>
    error?.message.startsWith('NOSCRIPT') ? [index] : []
  )
  if (unknown.length === 0) return replies
  // Redis forgets scripts when it restarts, so the text is only sent when it is asked for. EVAL
  // rather than SCRIPT LOAD, because BullMQ needs that permission as well.
  const retried = await run(
    unknown.map((index) => batches[index] as ScriptBatch),
    'eval'
  )
  unknown.forEach((index, position) => {
    replies[index] = retried[position] ?? [new Error('Redis did not answer'), null]
  })
  return replies
}

/** Refused because of its keys, not because scripts are forbidden: single queues may work. */
function isKeyRefusal(error: Error | null): boolean {
  if (!error) return false
  if (/CROSSSLOT|same slot/i.test(error.message)) return true
  return /^NOPERM/.test(error.message) && !/permissions? to run/i.test(error.message)
}

/** Scripts are forbidden for the Redis user, or the provider does not offer them. */
function isPermissionError(error: Error): boolean {
  return /^NOPERM|unknown command/i.test(error.message)
}

function askForLess(state: ConnectionState, reached: number): void {
  state.timeouts += 1
  if (state.timeouts < 2) return
  state.queueLimit = Math.max(MIN_SAMPLED_QUEUES, Math.floor(reached * 0.8))
}

class SampleTimeoutError extends Error {
  constructor() {
    super(`Redis took longer than ${TIME_BUDGET_MS / 1000}s`)
  }
}

async function withinTime<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SampleTimeoutError()), Math.max(0, timeoutMs))
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Connections that were removed, disabled or paused. Their counters are too old to compare. */
function forgetIdleStates(now: number): void {
  const currentSlot = Math.floor(now / QUEUE_HISTORY_INTERVAL_MS)
  for (const [connectionId, state] of states) {
    if (currentSlot - state.slot > MAX_COUNTED_MS / QUEUE_HISTORY_INTERVAL_MS + 1) {
      states.delete(connectionId)
    }
  }
}

export const __queueHistorySamplerTestUtils = {
  reset: () => states.clear(),
  states,
  slotOf,
}
