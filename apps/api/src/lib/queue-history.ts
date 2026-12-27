import {
  decodeQueueHistoryEntry,
  QUEUE_HISTORY_ROLLUP_MINUTES,
  QUEUE_HISTORY_SAMPLE_MINUTES,
  type QueueHistoryGap,
  type QueueHistoryPointRow,
  type QueueHistoryTotalsRow,
  queueHistoryRepository,
  redisDiscoveredQueueRepository,
} from '@durabull/dal'
import { mayContinueBackgroundWork } from './background-tasks'
import {
  isQueueHistoryEnabled,
  MAX_SAMPLED_QUEUES,
  QUEUE_HISTORY_INTERVAL_MS,
} from './queue-history-sampler'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
/** A day of five-minute points for the 24-hour chart, and room for a late hourly run. */
const SAMPLE_RETENTION_MS = 27 * HOUR_MS
/** A sample carries the time its interval began and may be written up to six minutes later. */
const LATE_SAMPLE_MS = 10 * MINUTE_MS
/** Newer samples are read as they are; older ones may only exist as hourly rows. */
const SAMPLE_RANGE_MS = 25 * HOUR_MS
const WEEK_MS = 7 * DAY_MS

/** Rows can be large, so deleting takes smaller steps than for health samples. */
export const QUEUE_HISTORY_DELETE_BATCH = 500
const MAX_DELETE_BATCHES = 40

/** Hours before it have their rows. Zero after a start, in case earlier runs were missed. */
let rolledUpUntil = 0

/** Hourly: builds hourly rows, then removes samples and hourly rows that are too old. */
export async function maintainQueueHistory(retentionDays: number, now = Date.now()): Promise<void> {
  const before = new Date(Math.floor((now - LATE_SAMPLE_MS) / HOUR_MS) * HOUR_MS)
  const since = new Date(rolledUpUntil)
  let failed = false
  for (const connectionId of await queueHistoryRepository.findConnectionsToRollUp(since, before)) {
    if (!mayContinueBackgroundWork()) return
    try {
      await queueHistoryRepository.rollUp(connectionId, since, before)
    } catch (error) {
      failed = true
      console.error(`[queue-history] Hourly rows failed for ${connectionId}:`, error)
    }
  }
  if (!failed) rolledUpUntil = before.getTime()

  // Without their hourly rows the samples are the only copy, so they stay for the next attempt.
  if (!failed) await deleteOlderThan(now - SAMPLE_RETENTION_MS, QUEUE_HISTORY_SAMPLE_MINUTES)
  await deleteOlderThan(now - retentionDays * DAY_MS)
}

async function deleteOlderThan(cutoffMs: number, resolutionMinutes?: number): Promise<void> {
  const cutoff = new Date(cutoffMs)
  for (let batch = 0; batch < MAX_DELETE_BATCHES && mayContinueBackgroundWork(); batch += 1) {
    const deleted = await queueHistoryRepository.deleteOlderThan(
      cutoff,
      QUEUE_HISTORY_DELETE_BATCH,
      { resolutionMinutes }
    )
    if (deleted < QUEUE_HISTORY_DELETE_BATCH) return
  }
}

/** Rates are per minute. Null always means "not known", never zero. */
export interface QueueHistoryPoint {
  capturedAt: string
  sampleCount: number
  waiting: number | null
  delayed: number | null
  active: number | null
  failed: number | null
  oldestWaitingSeconds: number | null
  addedPerMinute: number | null
  completedPerMinute: number | null
  failedPerMinute: number | null
}

const DEPTHS = ['waiting', 'delayed', 'active', 'failed', 'oldestWaitingSeconds'] as const
const COUNTS = ['added', 'completed', 'failures'] as const

/** One stored row, of a single queue or of all of them, in the same shape. */
interface Observation {
  capturedAt: number
  sampleCount: number
  depths: Record<(typeof DEPTHS)[number], number | null>
  /** Jobs counted and the seconds in which they were, or null when not known. */
  counts: Record<(typeof COUNTS)[number], { jobs: number; seconds: number } | null>
}

interface StoredRow {
  capturedAt: number
  /** Null when the row says nothing about the queue. */
  observation: Observation | null
  /** Why each count is missing or too small in this row, or null. */
  gaps: Record<(typeof COUNTS)[number], QueueHistoryGap | null>
  uncountedQueues: number
}

const NO_GAPS = { added: null, completed: null, failures: null }

function readQueueRow(row: QueueHistoryPointRow, knownSince: number | null): StoredRow {
  const capturedAt = row.capturedAt.getTime()
  const nothing = { capturedAt, observation: null, gaps: NO_GAPS, uncountedQueues: 0 }
  // Idle queues are not stored. A queue nobody knew at the time, or one beyond the limit, is not
  // stored either, and only the discovery date and the reach of the sample tell them apart.
  const idle = row.inScope && knownSince !== null && capturedAt >= knownSince
  if (row.value === null && !idle) return nothing
  const entry = decodeQueueHistoryEntry(row.value ?? '')
  if (!entry) return nothing
  const count = (jobs: number, unknownSeconds: number) => {
    const seconds = row.countedSeconds - unknownSeconds
    return seconds > 0 ? { jobs, seconds } : null
  }
  const gap = (unknownSeconds: number) =>
    unknownSeconds > 0 || entry.gap === 'incomplete' ? entry.gap : null
  return {
    capturedAt,
    gaps: {
      added: gap(entry.addedUnknown),
      completed: gap(entry.completedUnknown),
      failures: gap(entry.failuresUnknown),
    },
    uncountedQueues: 0,
    observation: {
      capturedAt,
      sampleCount: row.sampleCount,
      depths: entry,
      counts: {
        added: count(entry.added, entry.addedUnknown),
        completed: count(entry.completed, entry.completedUnknown),
        failures: count(entry.failures, entry.failuresUnknown),
      },
    },
  }
}

/** Redis did not let the sampler read any queue. The row's zeros mean nothing. */
function isRefused(row: QueueHistoryTotalsRow): boolean {
  return row.queueCount > 0 && row.sampledQueues === 0
}

function readTotalsRow(row: QueueHistoryTotalsRow): StoredRow {
  const count = (jobs: number | null, seconds: number) =>
    jobs === null || seconds === 0 ? null : { jobs, seconds }
  const capturedAt = row.capturedAt.getTime()
  if (isRefused(row)) {
    return { capturedAt, observation: null, gaps: NO_GAPS, uncountedQueues: 0 }
  }
  return {
    capturedAt,
    gaps: {
      added: row.addedUnknownQueues > 0 ? 'untraceable' : null,
      completed: row.completedUnknownQueues > 0 ? 'untraceable' : null,
      failures: row.failuresUnknownQueues > 0 ? 'untraceable' : null,
    },
    uncountedQueues: Math.max(row.completedUnknownQueues, row.failuresUnknownQueues),
    observation: {
      capturedAt,
      sampleCount: row.sampleCount,
      depths: row,
      counts: {
        added: count(row.added, row.addedSeconds),
        completed: count(row.completed, row.completedSeconds),
        failures: count(row.failures, row.failuresSeconds),
      },
    },
  }
}

interface Grid {
  start: number
  /** Start of the last bucket. */
  end: number
  bucketMs: number
}

/**
 * Widens the buckets until the range fits the point budget with both ends included. Rows from
 * before `from` are not read, so a first bucket that could only hold such a row is left out.
 */
function buildGrid(from: number, to: number, targetPoints: number, stepMs: number): Grid {
  let bucketMs = Math.max(1, Math.ceil((to - from) / stepMs / targetPoints)) * stepMs
  while (true) {
    const start = Math.floor((Math.ceil(from / stepMs) * stepMs) / bucketMs) * bucketMs
    const end = Math.floor(to / bucketMs) * bucketMs
    if ((end - start) / bucketMs + 1 <= targetPoints) return { start, end, bucketMs }
    bucketMs += stepMs
  }
}

function toSeries(rows: StoredRow[], grid: Grid, offsetMs = 0): QueueHistoryPoint[] {
  const buckets = new Map<number, Observation[]>()
  for (const { observation } of rows) {
    if (!observation) continue
    const bucket = Math.floor((observation.capturedAt + offsetMs) / grid.bucketMs) * grid.bucketMs
    const members = buckets.get(bucket)
    if (members) members.push(observation)
    else buckets.set(bucket, [observation])
  }
  const series: QueueHistoryPoint[] = []
  for (let time = grid.start; time <= grid.end; time += grid.bucketMs) {
    const members = buckets.get(time) ?? []
    const peak = (key: (typeof DEPTHS)[number]) =>
      members.reduce<number | null>((highest, { depths }) => {
        const value = depths[key]
        return value === null ? highest : Math.max(highest ?? value, value)
      }, null)
    const rate = (key: (typeof COUNTS)[number]) => {
      let jobs = 0
      let seconds = 0
      for (const { counts } of members) {
        jobs += counts[key]?.jobs ?? 0
        seconds += counts[key]?.seconds ?? 0
      }
      return seconds > 0 ? Math.round((jobs * 60 * 100) / seconds) / 100 : null
    }
    series.push({
      capturedAt: new Date(time).toISOString(),
      sampleCount: members.reduce((sum, member) => sum + member.sampleCount, 0),
      waiting: peak('waiting'),
      delayed: peak('delayed'),
      active: peak('active'),
      failed: peak('failed'),
      oldestWaitingSeconds: peak('oldestWaitingSeconds'),
      addedPerMinute: rate('added'),
      completedPerMinute: rate('completed'),
      failedPerMinute: rate('failures'),
    })
  }
  return series
}

type CountStatus = 'available' | 'partial' | 'unavailable'

export interface QueueHistoryCount {
  status: CountStatus
  /** Why it is missing or incomplete. */
  reason: QueueHistoryGap | null
}

/** From the least to the most important reason. */
const GAP_ORDER: QueueHistoryGap[] = ['baseline', 'reset', 'incomplete', 'untraceable']

function countAvailability(rows: StoredRow[], key: 'completed' | 'failures'): QueueHistoryCount {
  const sampled = rows.filter((row) => row.observation !== null)
  const missing = sampled.filter((row) => row.observation?.counts[key] === null)
  const reason = sampled.reduce<QueueHistoryGap>((worst, { gaps }) => {
    const gap = gaps[key] ?? 'baseline'
    return GAP_ORDER.indexOf(gap) > GAP_ORDER.indexOf(worst) ? gap : worst
  }, 'baseline')
  if (missing.length === sampled.length) return { status: 'unavailable', reason }
  // The first sample after a start never has counts; that alone is not worth a remark.
  if (reason === 'baseline' && missing.length <= 1) return { status: 'available', reason: null }
  return { status: 'partial', reason }
}

export type QueueHistoryComparison =
  /** `series` is null until the comparison is asked for. */
  | { available: true; offsetDays: number; series: QueueHistoryPoint[] | null }
  | {
      available: false
      /** `plan`: a higher plan has enough history. `range`: too long for any retention. */
      reason: 'plan' | 'range' | 'retention'
      offsetDays: number
      requiredDays: number
    }

export interface QueueHistoryOptions {
  connectionId: string
  /** Which Redis and prefix the connection points to, see `queueHistorySource`. */
  source: string
  /** Without a name, the totals of the connection. */
  queueName?: string
  from: Date
  to: Date
  /** Length the person asked for, before the plan's window shortened it. */
  requestedMinutes: number
  targetPoints: number
  compare: boolean
  /** What the plan shows, or null without plans. */
  visibleDays: number | null
  /** What this deployment keeps at most. */
  retentionDays: number
}

export async function getQueueHistory(options: QueueHistoryOptions) {
  const { connectionId, source, queueName } = options
  const [discovered, latest] = await Promise.all([
    queueName === undefined
      ? null
      : redisDiscoveredQueueRepository.findByConnectionAndName(connectionId, queueName),
    queueHistoryRepository.findLatest(connectionId, source),
  ])
  // Samples carry the start of their interval, so the first one may be dated before the discovery.
  const knownSince = discovered ? discovered.createdAt.getTime() - QUEUE_HISTORY_INTERVAL_MS : null

  const load = async (resolutionMinutes: number, from: number, toExclusive: number) => {
    if (toExclusive <= from) return []
    const range = {
      connectionId,
      source,
      resolutionMinutes,
      from: new Date(from),
      toExclusive: new Date(toExclusive),
    }
    if (queueName === undefined) {
      return (await queueHistoryRepository.findTotals(range)).map(readTotalsRow)
    }
    const rows = await queueHistoryRepository.findQueuePoints({ ...range, queueName })
    return rows.map((row) => readQueueRow(row, knownSince))
  }
  const loadSamples = (from: number, toExclusive: number) =>
    load(QUEUE_HISTORY_SAMPLE_MINUTES, from, toExclusive)
  /** Hourly rows, and the samples of the latest hours, which have none yet. */
  const loadHourly = async (from: number, toExclusive: number) => {
    const rows = await load(QUEUE_HISTORY_ROLLUP_MINUTES, from, toExclusive)
    const last = rows[rows.length - 1]
    return [...rows, ...(await loadSamples(last ? last.capturedAt + HOUR_MS : from, toExclusive))]
  }

  const to = options.to.getTime()
  const from = options.from.getTime()
  const comparison = planComparison(options)
  const comparing = options.compare && comparison.available
  // Earlier weeks only exist as hourly rows, and an hour's peak must not be compared with the
  // peak of five minutes.
  const hourly = comparing || from < to - SAMPLE_RANGE_MS
  const grid = buildGrid(
    from,
    to,
    options.targetPoints,
    (hourly ? QUEUE_HISTORY_ROLLUP_MINUTES : QUEUE_HISTORY_SAMPLE_MINUTES) * MINUTE_MS
  )
  const loadRange = hourly ? loadHourly : loadSamples
  // Never before `from`, where the plan's window begins, even if the first bucket does.
  const firstRow = Math.max(grid.start, from)
  const rows = await loadRange(firstRow, grid.end + grid.bucketMs)

  // The current bucket stays empty for the first minutes. While samples arrive that is no gap.
  const latestAt = latest?.capturedAt.getTime() ?? null
  const fresh = latestAt !== null && to - latestAt < 3 * QUEUE_HISTORY_INTERVAL_MS
  while (fresh && grid.end > grid.start && grid.end > latestAt) grid.end -= grid.bucketMs
  const series = toSeries(rows, grid)

  let previous: QueueHistoryComparison = comparison.available
    ? { ...comparison, series: null }
    : comparison
  if (comparing) {
    const offsetMs = comparison.offsetDays * DAY_MS
    const earlier = await loadRange(firstRow - offsetMs, grid.end + grid.bucketMs - offsetMs)
    // Moved forward before they are put into buckets, because a bucket may not divide the offset.
    previous = { ...comparison, series: toSeries(earlier, grid, offsetMs) }
  }

  const sampledBuckets = series.filter((point) => point.sampleCount > 0).length
  const uncountedQueues = rows.reduce((most, row) => Math.max(most, row.uncountedQueues), 0)
  const sampledThrough = latest?.sampledThrough || null
  return {
    collectionEnabled: isQueueHistoryEnabled(),
    sampleIntervalMinutes: QUEUE_HISTORY_SAMPLE_MINUTES,
    /** Newest sample of the connection, whatever the selected range. */
    latestSampleAt: latest?.capturedAt.toISOString() ?? null,
    coverage: {
      /** The first queues in byte order of their names, once there are more than the limit. */
      limit: MAX_SAMPLED_QUEUES,
      queueCount: latest?.queueCount ?? 0,
      sampledQueues: latest?.sampledQueues ?? 0,
      sampledThrough,
      /** False when the Redis user of the connection may not read the queues. */
      readable: latest === null || !isRefused(latest),
      /** False for a queue that is not in the sampled part. */
      included:
        queueName === undefined ||
        sampledThrough === null ||
        Buffer.compare(Buffer.from(queueName), Buffer.from(sampledThrough)) <= 0,
    },
    range: {
      from: new Date(grid.start).toISOString(),
      to: new Date(grid.end).toISOString(),
      bucketMinutes: grid.bucketMs / MINUTE_MS,
      totalBuckets: series.length,
      sampledBuckets,
    },
    completed: countAvailability(rows, 'completed'),
    failed: countAvailability(rows, 'failures'),
    /** Queues of the connection whose finished jobs could not be counted at some point. */
    uncountedQueues,
    series,
    previous,
  }
}

/**
 * The same weekdays one week earlier (full days of 24 hours, so an hour off after a clock change), or two for ranges beyond a week, so that weekends meet
 * weekends. Only offered when all of the earlier period lies inside the visible window.
 */
function planComparison(
  options: QueueHistoryOptions
): { available: true; offsetDays: number } | Extract<QueueHistoryComparison, { available: false }> {
  const requestedMs = options.requestedMinutes * MINUTE_MS
  const offsetMs = Math.max(1, Math.ceil(requestedMs / WEEK_MS)) * WEEK_MS
  const offsetDays = offsetMs / DAY_MS
  const requiredDays = Math.ceil((requestedMs + offsetMs) / DAY_MS)
  const unavailable = (reason: 'plan' | 'range' | 'retention') =>
    ({ available: false, reason, offsetDays, requiredDays }) as const
  if (requiredDays > 30) return unavailable('range')
  if (requiredDays > options.retentionDays) return unavailable('retention')
  if (options.visibleDays !== null && requiredDays > options.visibleDays) return unavailable('plan')
  return { available: true, offsetDays }
}

export const __queueHistoryTestUtils = {
  reset: () => {
    rolledUpUntil = 0
  },
}
