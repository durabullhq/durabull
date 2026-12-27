import { createHash } from 'node:crypto'
import { and, asc, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { queueHistory } from '../db/schemas/queue-history/schema'
import type { NewQueueHistoryRow } from '../db/schemas/queue-history/types'
import { redisDiscoveredQueue } from '../db/schemas/redis-discovered-queue/schema'
import { type BackgroundFence, ownsBackgroundWorkSql } from './background-lease'

export const QUEUE_HISTORY_SAMPLE_MINUTES = 5
export const QUEUE_HISTORY_ROLLUP_MINUTES = 60

/**
 * Why a count is missing. Ordered: the highest one is kept when samples are combined, so that a
 * lasting reason is not hidden behind the one-off gap after a restart.
 */
export const QUEUE_HISTORY_GAP = {
  /** First sample of the queue: nothing to compare with. */
  baseline: 'a',
  /** Its counters went backwards. */
  reset: 'b',
  /** Counts are shown, but the workers' own counters do not explain every job that left. */
  incomplete: 'c',
  /** Finished jobs were removed before they could be counted. */
  untraceable: 'd',
} as const
export type QueueHistoryGap = keyof typeof QUEUE_HISTORY_GAP

export interface QueueHistoryEntry {
  waiting: number
  delayed: number
  active: number
  failed: number
  /** Sums over the samples in which they were known. */
  added: number
  completed: number
  failures: number
  /** Null while nothing waits, or when the oldest job cannot be determined. */
  oldestWaitingSeconds: number | null
  /** Part of the row's counted seconds in which the count was not known. */
  addedUnknown: number
  completedUnknown: number
  failuresUnknown: number
  gap: QueueHistoryGap | null
}

/**
 * Tells the Redis and prefix a row came from, so that history of another one is never joined to
 * it. Credentials are left out: changing a password does not change the queues.
 */
export function queueHistorySource(url: string, prefix: string): string {
  let place = url
  try {
    const { hostname, port, pathname } = new URL(url)
    place = `${hostname.toLowerCase()}:${port || '6379'}/${pathname.replace(/^\/+/, '') || '0'}`
  } catch {
    place = url.replace(/\/\/[^/]*@/, '//')
  }
  return createHash('sha256').update(`${place}\n${prefix}`).digest('base64url').slice(0, 10)
}

/** The queue was expected but had no keys in Redis, or they could not be read. Not an idle queue. */
const ABSENT = 'x'

/** Fixed length, whatever the name looks like. 60 bits keep thousands of names apart. */
export function queueHistoryKey(queueName: string): string {
  return createHash('sha256').update(queueName).digest('base64url').slice(0, 10)
}

/**
 * Zeros are written as nothing and trailing separators are dropped, so the usual entry takes 10 to
 * 25 bytes. An empty result means "exists and is completely idle"; such queues are not stored.
 */
export function encodeQueueHistoryEntry(entry: QueueHistoryEntry | null): string {
  if (!entry) return ABSENT
  return [
    entry.waiting || '',
    entry.delayed || '',
    entry.active || '',
    entry.failed || '',
    entry.added || '',
    entry.completed || '',
    entry.failures || '',
    entry.oldestWaitingSeconds ?? '',
    entry.addedUnknown || '',
    entry.completedUnknown || '',
    entry.failuresUnknown || '',
    entry.gap ? QUEUE_HISTORY_GAP[entry.gap] : '',
  ]
    .join(',')
    .replace(/,+$/, '')
}

export function decodeQueueHistoryEntry(value: string): QueueHistoryEntry | null {
  if (value === ABSENT) return null
  const parts = value.split(',')
  const number = (index: number) => Number(parts[index] || 0)
  const gap = Object.entries(QUEUE_HISTORY_GAP).find(([, code]) => code === parts[11])?.[0]
  return {
    waiting: number(0),
    delayed: number(1),
    active: number(2),
    failed: number(3),
    added: number(4),
    completed: number(5),
    failures: number(6),
    oldestWaitingSeconds: parts[7] ? Number(parts[7]) : null,
    addedUnknown: number(8),
    completedUnknown: number(9),
    failuresUnknown: number(10),
    gap: (gap as QueueHistoryGap | undefined) ?? null,
  }
}

export interface QueueHistoryPointRow {
  capturedAt: Date
  sampleCount: number
  countedSeconds: number
  /** Null when the row has nothing about the queue. */
  value: string | null
  /** False when the queue was beyond the part of the connection that was read. */
  inScope: boolean
}

export type QueueHistoryTotalsRow = Omit<
  typeof queueHistory.$inferSelect,
  'connectionId' | 'resolutionMinutes' | 'source' | 'queues'
>

interface Range {
  connectionId: string
  source: string
  resolutionMinutes: number
  from: Date
  toExclusive: Date
}

function inRange(range: Range) {
  return and(
    eq(queueHistory.connectionId, range.connectionId),
    eq(queueHistory.source, range.source),
    eq(queueHistory.resolutionMinutes, range.resolutionMinutes),
    gte(queueHistory.capturedAt, range.from),
    lt(queueHistory.capturedAt, range.toExclusive)
  )
}

const totalsColumns = {
  capturedAt: queueHistory.capturedAt,
  sampleCount: queueHistory.sampleCount,
  countedSeconds: queueHistory.countedSeconds,
  queueCount: queueHistory.queueCount,
  sampledQueues: queueHistory.sampledQueues,
  sampledThrough: queueHistory.sampledThrough,
  waiting: queueHistory.waiting,
  delayed: queueHistory.delayed,
  active: queueHistory.active,
  failed: queueHistory.failed,
  oldestWaitingSeconds: queueHistory.oldestWaitingSeconds,
  added: queueHistory.added,
  completed: queueHistory.completed,
  failures: queueHistory.failures,
  addedSeconds: queueHistory.addedSeconds,
  completedSeconds: queueHistory.completedSeconds,
  failuresSeconds: queueHistory.failuresSeconds,
  addedUnknownQueues: queueHistory.addedUnknownQueues,
  completedUnknownQueues: queueHistory.completedUnknownQueues,
  failuresUnknownQueues: queueHistory.failuresUnknownQueues,
}

export const queueHistoryRepository = {
  /**
   * Known queue names in byte order, which no database collation changes. The order decides which
   * queues are read when a connection has more of them than the limit.
   */
  async listQueueNames(connectionId: string, limit: number): Promise<string[]> {
    const db = await getDb()
    const rows = await db
      .select({ name: redisDiscoveredQueue.name })
      .from(redisDiscoveredQueue)
      .where(eq(redisDiscoveredQueue.connectionId, connectionId))
      .orderBy(sql`${redisDiscoveredQueue.name} collate "C"`)
      .limit(limit)
    return rows.map((row) => row.name)
  },

  /** False when the sample was already stored or the process no longer owns the background jobs. */
  async record(
    row: Omit<NewQueueHistoryRow, 'resolutionMinutes'>,
    fence?: BackgroundFence | null
  ): Promise<boolean> {
    const db = await getDb()
    const stored = await db.execute(sql`
      INSERT INTO ${queueHistory} (
        connection_id, resolution_minutes, captured_at, source, sample_count, counted_seconds,
        queue_count, sampled_queues, sampled_through, waiting, delayed, active, failed,
        oldest_waiting_seconds, added, completed, failures, added_seconds, completed_seconds,
        failures_seconds, added_unknown_queues, completed_unknown_queues, failures_unknown_queues,
        queues
      )
      SELECT ${row.connectionId}::uuid, ${QUEUE_HISTORY_SAMPLE_MINUTES}::smallint,
        ${row.capturedAt.toISOString()}::timestamptz, ${row.source}::text,
        1::smallint, ${row.countedSeconds ?? 0}::integer,
        ${row.queueCount}::integer, ${row.sampledQueues}::integer,
        ${row.sampledThrough ?? null}::text, ${row.waiting}::bigint, ${row.delayed}::bigint,
        ${row.active}::bigint, ${row.failed}::bigint, ${row.oldestWaitingSeconds ?? null}::bigint,
        ${row.added ?? null}::bigint, ${row.completed ?? null}::bigint,
        ${row.failures ?? null}::bigint, ${row.addedSeconds ?? 0}::integer,
        ${row.completedSeconds ?? 0}::integer, ${row.failuresSeconds ?? 0}::integer,
        ${row.addedUnknownQueues ?? 0}::integer,
        ${row.completedUnknownQueues ?? 0}::integer, ${row.failuresUnknownQueues ?? 0}::integer,
        ${JSON.stringify(row.queues)}::text::jsonb
      WHERE ${ownsBackgroundWorkSql(fence)}
      ON CONFLICT DO NOTHING
      RETURNING sample_count
    `)
    return stored.rows.length > 0
  },

  /** One queue's entries. The rest of each row is left in the database. */
  async findQueuePoints(range: Range & { queueName: string }): Promise<QueueHistoryPointRow[]> {
    const db = await getDb()
    return db
      .select({
        capturedAt: queueHistory.capturedAt,
        sampleCount: queueHistory.sampleCount,
        countedSeconds: queueHistory.countedSeconds,
        value: sql<string | null>`${queueHistory.queues} ->> ${queueHistoryKey(range.queueName)}`,
        inScope: sql<boolean>`(${queueHistory.sampledThrough} is null or ${range.queueName}::text collate "C" <= ${queueHistory.sampledThrough} collate "C")`,
      })
      .from(queueHistory)
      .where(inRange(range))
      .orderBy(asc(queueHistory.capturedAt))
  },

  async findTotals(range: Range): Promise<QueueHistoryTotalsRow[]> {
    const db = await getDb()
    return db
      .select(totalsColumns)
      .from(queueHistory)
      .where(inRange(range))
      .orderBy(asc(queueHistory.capturedAt))
  },

  async findLatest(connectionId: string, source: string): Promise<QueueHistoryTotalsRow | null> {
    const db = await getDb()
    const [row] = await db
      .select(totalsColumns)
      .from(queueHistory)
      .where(
        and(
          eq(queueHistory.connectionId, connectionId),
          eq(queueHistory.source, source),
          eq(queueHistory.resolutionMinutes, QUEUE_HISTORY_SAMPLE_MINUTES)
        )
      )
      .orderBy(desc(queueHistory.capturedAt))
      .limit(1)
    return row ?? null
  },

  /** Connections with samples in finished hours that have no hourly row yet. */
  async findConnectionsToRollUp(since: Date, before: Date): Promise<string[]> {
    const db = await getDb()
    const result = await db.execute<{ connection_id: string }>(sql`
      SELECT DISTINCT sample.connection_id
      FROM ${queueHistory} sample
      WHERE sample.resolution_minutes = ${QUEUE_HISTORY_SAMPLE_MINUTES}
        AND sample.captured_at >= ${since.toISOString()}::timestamptz
        AND sample.captured_at < ${before.toISOString()}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM ${queueHistory} hourly
          WHERE hourly.connection_id = sample.connection_id
            AND hourly.resolution_minutes = ${QUEUE_HISTORY_ROLLUP_MINUTES}
            AND hourly.captured_at = ${hourOf(sql`sample.captured_at`)}
        )
    `)
    return result.rows.map((row) => row.connection_id)
  },

  /**
   * Builds the missing hourly rows of one connection. It runs inside the database, so no history
   * travels to the application and back. Depths keep their peak, counts are added up.
   *
   * An idle queue has no entry in a sample, and neither has one that was not discovered yet. The
   * first entry of a new queue says so (gap "baseline"), and then the samples before it count as
   * unknown time. An hour in which the connection got another address only describes the last one.
   */
  async rollUp(connectionId: string, since: Date, before: Date): Promise<number> {
    const db = await getDb()
    const peak = (index: number) =>
      sql`max(coalesce(nullif(part[${sql.raw(String(index))}], ''), '0')::bigint)`
    const total = (index: number) =>
      sql`sum(coalesce(nullif(part[${sql.raw(String(index))}], ''), '0')::bigint)`
    const unknown = (index: number) => sql`sum(
      CASE WHEN value = ${ABSENT} THEN counted_seconds
        ELSE coalesce(nullif(part[${sql.raw(String(index))}], ''), '0')::bigint END
      + CASE WHEN part[12] = ${QUEUE_HISTORY_GAP.baseline} THEN seconds_before ELSE 0 END)`
    const blankZero = (value: ReturnType<typeof sql>) =>
      sql`coalesce(nullif(${value}, 0)::text, '')`
    const result = await db.execute(sql`
      WITH sample AS MATERIALIZED (
        SELECT *, ${hourOf(sql`captured_at`)} AS hour,
          last_value(source) OVER (
            PARTITION BY ${hourOf(sql`captured_at`)} ORDER BY captured_at
            ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
          ) AS last_source
        FROM ${queueHistory}
        WHERE connection_id = ${connectionId}::uuid
          AND resolution_minutes = ${QUEUE_HISTORY_SAMPLE_MINUTES}
          AND captured_at >= ${since.toISOString()}::timestamptz
          AND captured_at < ${before.toISOString()}::timestamptz
      ), missing AS (
        SELECT *, sum(counted_seconds) OVER (PARTITION BY hour ORDER BY captured_at) AS elapsed
        FROM sample WHERE source = last_source AND NOT EXISTS (
          SELECT 1 FROM ${queueHistory} hourly
          WHERE hourly.connection_id = ${connectionId}::uuid
            AND hourly.resolution_minutes = ${QUEUE_HISTORY_ROLLUP_MINUTES}
            AND hourly.captured_at = sample.hour
        )
      ), entry AS (
        SELECT hour, key, bool_and(value = ${ABSENT}) AS absent, rtrim(concat_ws(',',
          ${blankZero(peak(1))}, ${blankZero(peak(2))}, ${blankZero(peak(3))},
          ${blankZero(peak(4))}, ${blankZero(total(5))}, ${blankZero(total(6))},
          ${blankZero(total(7))}, coalesce(max(nullif(part[8], '')::bigint)::text, ''),
          ${blankZero(unknown(9))}, ${blankZero(unknown(10))}, ${blankZero(unknown(11))},
          coalesce(max(nullif(part[12], '') collate "C"), '')
        ), ',') AS value
        FROM (
          SELECT hour, key, value, counted_seconds,
            elapsed - counted_seconds
              - coalesce(lag(elapsed) OVER (PARTITION BY hour, key ORDER BY captured_at), 0)
              AS seconds_before,
            CASE WHEN value = ${ABSENT} THEN NULL ELSE string_to_array(value, ',') END AS part
          FROM missing CROSS JOIN LATERAL jsonb_each_text(queues)
        ) parts
        GROUP BY hour, key
      ), packed AS (
        SELECT hour, jsonb_object_agg(key, CASE WHEN absent THEN ${ABSENT} ELSE value END) AS queues
        FROM entry WHERE absent OR value <> '' GROUP BY hour
      )
      INSERT INTO ${queueHistory} (
        connection_id, resolution_minutes, captured_at, source, sample_count, counted_seconds,
        queue_count, sampled_queues, sampled_through, waiting, delayed, active, failed,
        oldest_waiting_seconds, added, completed, failures, added_seconds, completed_seconds,
        failures_seconds, added_unknown_queues, completed_unknown_queues, failures_unknown_queues,
        queues
      )
      SELECT ${connectionId}::uuid, ${QUEUE_HISTORY_ROLLUP_MINUTES}, missing.hour,
        min(source), sum(sample_count), sum(counted_seconds), max(queue_count),
        max(sampled_queues),
        -- '' is a sample that Redis refused; it only counts when there is no other.
        CASE WHEN max(sampled_queues) = 0 THEN min(sampled_through collate "C")
          ELSE min(nullif(sampled_through, '') collate "C") END, max(waiting), max(delayed),
        max(active), max(failed), max(oldest_waiting_seconds), sum(added), sum(completed),
        sum(failures), sum(added_seconds), sum(completed_seconds), sum(failures_seconds),
        max(added_unknown_queues), max(completed_unknown_queues),
        max(failures_unknown_queues),
        coalesce((SELECT packed.queues FROM packed WHERE packed.hour = missing.hour), '{}'::jsonb)
      FROM missing
      GROUP BY missing.hour
      ON CONFLICT DO NOTHING
      RETURNING sample_count
    `)
    return result.rows.length
  },

  /** Deletes in batches; the caller repeats until fewer than `limit` rows were removed. */
  async deleteOlderThan(
    cutoff: Date,
    limit: number,
    filter: { resolutionMinutes?: number; connectionIds?: string[] } = {}
  ): Promise<number> {
    if (filter.connectionIds?.length === 0) return 0
    const db = await getDb()
    const resolutions = filter.resolutionMinutes
      ? [filter.resolutionMinutes]
      : [QUEUE_HISTORY_SAMPLE_MINUTES, QUEUE_HISTORY_ROLLUP_MINUTES]
    const expired = db
      .select({
        connectionId: queueHistory.connectionId,
        resolutionMinutes: queueHistory.resolutionMinutes,
        capturedAt: queueHistory.capturedAt,
      })
      .from(queueHistory)
      .where(
        and(
          inArray(queueHistory.resolutionMinutes, resolutions),
          lt(queueHistory.capturedAt, cutoff),
          filter.connectionIds
            ? inArray(queueHistory.connectionId, filter.connectionIds)
            : undefined
        )
      )
      .limit(limit)
    const deleted = await db
      .delete(queueHistory)
      .where(
        sql`(${queueHistory.connectionId}, ${queueHistory.resolutionMinutes}, ${queueHistory.capturedAt}) in (${expired})`
      )
      .returning({ sampleCount: queueHistory.sampleCount })
    return deleted.length
  },
}

function hourOf(timestamp: ReturnType<typeof sql>) {
  return sql`to_timestamp(floor(extract(epoch from ${timestamp}) / 3600) * 3600)`
}
