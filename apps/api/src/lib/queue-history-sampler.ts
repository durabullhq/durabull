import { createHash } from 'node:crypto'
import {
  encodeQueueHistoryEntry,
  QUEUE_HISTORY_SAMPLE_MINUTES,
  type QueueHistoryEntry,
  queueHistoryKey,
  queueHistoryRepository,
  type RedisConnection,
  redisDiscoveredQueueRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import type { Redis } from 'ioredis'
import { backgroundFence, mayContinueBackgroundWork } from './background-tasks'
import { toRedisConnectionOptions } from './connection-options'
import {
  parseQueueReading,
  QUEUE_READING_SCRIPT,
  type QueueReading,
  toHistoryEntry,
} from './queue-history-reading'
import { getRedis } from './redis'

/**
 * Five minutes: enough points for a day's chart (288), a fifth of the traffic of sampling with
 * every poll, and short enough that a new connection shows something while its owner still looks.
 */
export const QUEUE_HISTORY_INTERVAL_MS = QUEUE_HISTORY_SAMPLE_MINUTES * 60_000
/** Queues per connection. Beyond it, the first ones in byte order of their names are sampled. */
export const MAX_SAMPLED_QUEUES = 2_000
/** One script call blocks the customer's Redis for about half a millisecond with this many. */
const QUEUES_PER_SCRIPT = 25
/** Between two round trips the deadline and the job lease are checked. */
const SCRIPTS_PER_ROUND_TRIP = 10
const TIME_BUDGET_MS = 5_000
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
  /** Cluster proxies refuse scripts whose keys belong to different slots. */
  oneQueuePerScript: boolean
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
    const source = `${connection.url}\n${connection.prefix}`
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
    })

    const names = await queueHistoryRepository.listQueueNames(connection.id, MAX_SAMPLED_QUEUES + 1)
    if (names.length === 0) return
    const queueCount =
      names.length > MAX_SAMPLED_QUEUES
        ? await redisDiscoveredQueueRepository.countByConnection(connection.id)
        : names.length

    redis ??= await getRedis(
      connection.id,
      connection.url,
      connection.name,
      toRedisConnectionOptions(connection.allowSelfSignedCerts),
      { cache: false }
    )
    await sampleQueues(connection, redis, names.slice(0, MAX_SAMPLED_QUEUES), {
      queueCount,
      previous: state && now - state.readAt <= MAX_COUNTED_MS ? state : null,
      slot,
    })
  } catch (error) {
    console.error(
      `[queue-history] Sample failed for ${connection?.id}:`,
      // Only the message: a refused command carries its arguments.
      error instanceof Error ? error.message : 'unknown error'
    )
  } finally {
    if (!probe.shared) redis?.disconnect(false)
  }
}

async function sampleQueues(
  connection: RedisConnection,
  redis: Redis,
  names: string[],
  options: { queueCount: number; previous: ConnectionState | null; slot: number }
): Promise<void> {
  const { previous } = options
  const state = states.get(connection.id)
  if (!state) return
  const deadline = Date.now() + TIME_BUDGET_MS
  const keys = names.map(queueHistoryKey)
  const readings: Array<TimedReading | null> = []
  let answered = false
  let lastError: Error | null = null

  while (readings.length < names.length) {
    const batchSize = state.oneQueuePerScript ? 1 : QUEUES_PER_SCRIPT
    const start = readings.length
    // Losing the race against the clock keeps what was read: the names are sorted, so the sample
    // then covers the queues up to a certain name, exactly like one that reached the limit.
    if (start > 0 && Date.now() >= deadline) break
    if (!mayContinueBackgroundWork()) return
    const end = Math.min(names.length, start + QUEUES_PER_SCRIPT * SCRIPTS_PER_ROUND_TRIP)
    const batches: ScriptBatch[] = []
    for (let from = start; from < end; from += batchSize) {
      const to = Math.min(end, from + batchSize)
      const before = keys.slice(from, to).flatMap((key) => previous?.readings.get(key)?.at ?? [])
      batches.push({
        names: names.slice(from, to),
        since: before.length > 0 ? Math.min(...before) : Date.now(),
      })
    }
    let replies: ScriptReply[]
    try {
      replies = await withinTime(
        runScripts(redis, connection.prefix, batches),
        deadline - Date.now()
      )
    } catch (error) {
      if (start > 0 && error instanceof SampleTimeoutError) break
      throw error
    }
    if (!state.oneQueuePerScript && replies.some(([error]) => isCrossSlot(error))) {
      state.oneQueuePerScript = true
      continue
    }
    replies.forEach(([error, reply], index) => {
      const [time, ...lines] = Array.isArray(reply) ? reply : []
      if (error) lastError = error
      else answered = true
      batches[index]?.names.forEach((_, queue) => {
        const reading = parseQueueReading(lines[queue])
        readings.push(reading && { ...reading, at: Number(time) })
      })
    })
  }
  // Nothing at all could be read: that is a gap, not a connection full of missing queues.
  if (!answered) throw lastError ?? new Error('Redis did not answer')

  const readAt = Date.now()
  const sampled = names.slice(0, readings.length)
  const totals = new SampleTotals()
  const queues: Record<string, string> = {}
  const current = new Map<string, TimedReading>()
  sampled.forEach((_, index) => {
    const reading = readings[index]
    const key = keys[index]
    let entry: QueueHistoryEntry | null = null
    if (reading) {
      current.set(key, reading)
      entry = toHistoryEntry(reading, previous ? previous.readings.get(key) : null)
      totals.add(entry)
    }
    const encoded = encodeQueueHistoryEntry(entry)
    if (encoded !== '') queues[key] = encoded
  })

  const elapsedMs = previous ? readAt - previous.readAt : 0
  Object.assign(state, { readAt, readings: current })
  await queueHistoryRepository.record(
    {
      connectionId: connection.id,
      capturedAt: new Date(options.slot * QUEUE_HISTORY_INTERVAL_MS),
      countedSamples: previous ? 1 : 0,
      countedSeconds: previous ? Math.max(1, Math.round(elapsedMs / 1000)) : 0,
      queueCount: options.queueCount,
      sampledQueues: sampled.length,
      sampledThrough:
        sampled.length < options.queueCount ? (sampled[sampled.length - 1] ?? null) : null,
      ...totals.toColumns(previous !== null),
      queues,
    },
    backgroundFence()
  )
}

class SampleTotals {
  private readonly sums = { waiting: 0, delayed: 0, active: 0, failed: 0 }
  private readonly counts = { added: 0, completed: 0, failures: 0 }
  private readonly unknown = { added: 0, completed: 0, failures: 0 }
  private oldest: number | null = null

  add(entry: QueueHistoryEntry): void {
    for (const key of ['waiting', 'delayed', 'active', 'failed'] as const) {
      this.sums[key] += entry[key]
    }
    for (const key of ['added', 'completed', 'failures'] as const) {
      this.counts[key] += entry[key]
      this.unknown[key] += entry[`${key}Unknown`]
    }
    if (entry.oldestWaitingSeconds !== null) {
      this.oldest = Math.max(this.oldest ?? 0, entry.oldestWaitingSeconds)
    }
  }

  toColumns(counted: boolean) {
    // "0 completed" next to a queue that could not be counted would read as "nothing happened".
    const total = (key: 'added' | 'completed' | 'failures') =>
      !counted || (this.counts[key] === 0 && this.unknown[key] > 0) ? null : this.counts[key]
    return {
      ...this.sums,
      oldestWaitingSeconds: this.oldest,
      added: total('added'),
      completed: total('completed'),
      failures: total('failures'),
      addedUnknownQueues: this.unknown.added,
      completedUnknownQueues: this.unknown.completed,
      failuresUnknownQueues: this.unknown.failures,
    }
  }
}

interface ScriptBatch {
  names: string[]
  since: number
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
      if (command === 'evalsha') pipeline.evalsha(SCRIPT_SHA, keys.length, ...keys, since)
      else pipeline.eval(QUEUE_READING_SCRIPT, keys.length, ...keys, since)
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

function isCrossSlot(error: Error | null): boolean {
  return error !== null && /CROSSSLOT|same slot/i.test(error.message)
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
