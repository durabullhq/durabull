import { DEMO_ID_PATTERN } from '@durabull/utils/demo-account'
import { and, eq, lt, type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { alertEvent } from '../db/schemas/alert-event/schema'
import { billingResourceSuspension } from '../db/schemas/billing/schema'
import { member, organization } from '../db/schemas/organization/schema'
import { queueHistory } from '../db/schemas/queue-history/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { redisDiscoveredQueue } from '../db/schemas/redis-discovered-queue/schema'
import { user } from '../db/schemas/user/schema'
import { weeklyEmailDelivery, weeklyEmailOptOut } from '../db/schemas/weekly-email/schema'
import { type BackgroundFence, ownsBackgroundWorkSql } from './background-lease'
import { QUEUE_HISTORY_SAMPLE_MINUTES } from './queue-history'

export interface WeeklyEmailOrganization {
  id: string
  name: string
  slug: string
}

export interface WeeklyEmailTurn extends WeeklyEmailOrganization {
  /** Where it stands in this week's order. */
  turn: string
}

export interface WeeklyEmailRecipient {
  userId: string
  email: string
}

export interface WeeklyConnectionPeriod {
  /** Time in which jobs could be counted at all. */
  countedSeconds: number
  peakWaiting: number
  /** Queues beyond the recording limit, or that Redis did not let us read. */
  unreadQueues: number
  /** Queues with a noticeable part of the time in which their finished jobs were not countable. */
  uncountedQueues: number
  added: number
  completed: number
  failures: number
  /** The same without the uncounted queues, so that a failure rate compares like with like. */
  countableCompleted: number
  countableFailures: number
}

export interface WeeklyWorstQueue {
  /** Null when the queue is no longer known. */
  name: string | null
  completed: number
  failures: number
  countable: boolean
}

export interface WeeklyConnectionStats {
  /** Null, like `previous`, when nothing was recorded or Redis refused to be read all the time. */
  current: WeeklyConnectionPeriod | null
  previous: WeeklyConnectionPeriod | null
  worst: WeeklyWorstQueue[]
  longestWait: { name: string | null; seconds: number } | null
  /** Part of the current period in which Redis did not let us read any queue. */
  refusedSeconds: number
}

/** Uncounted seconds that are not worth a remark: an hour of a week, half an hour of a day. */
const toleratedOf = (counted: SQL) => sql`least(3600, ${counted} / 48.0)`

const time = (date: Date) => sql`${date.toISOString()}::timestamptz`

/** Aliases `m` (membership) and `u` (its user). Repeated by the claim, so a late no still counts. */
function mayReceive(weekStart: Date): SQL {
  return sql`string_to_array(replace(m.role, ' ', ''), ',') && ARRAY['owner', 'admin']
    AND u.email_verified
    AND NOT EXISTS (SELECT 1 FROM ${weeklyEmailOptOut} o WHERE o.user_id = u.id)
    AND NOT EXISTS (
      SELECT 1 FROM ${billingResourceSuspension} s
      WHERE s.resource_kind = 'member' AND s.resource_id = m.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${weeklyEmailDelivery} d
      WHERE d.organization_id = m.organization_id AND d.user_id = u.id
        AND d.week_start = ${time(weekStart)}
    )`
}

/** Alias `c`: enabled, not suspended as unreachable and not paused by the plan. */
const isMonitored = sql`c.enabled AND c.unreachable_suspended_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM ${billingResourceSuspension} s
  WHERE s.resource_kind = 'connection' AND s.resource_id = c.id::text
)`

/**
 * Sorts whoever waited longest for an email first, so that a weekly limit does not always leave
 * out the same ones. Those who waited equally long are in a different order every week. Only looks
 * at earlier weeks, so the order stays the same while this week's emails go out.
 */
function turnOf(weekStart: Date, id: SQL, deliveries: SQL): SQL {
  return sql`(
    SELECT coalesce(to_char(max(d.week_start) AT TIME ZONE 'UTC', 'YYYYMMDD'), '00000000')
    FROM ${weeklyEmailDelivery} d
    WHERE ${deliveries} AND d.week_start < ${time(weekStart)}
  ) || md5(${id} || ${weekStart.toISOString()}::text)`
}

export const weeklyEmailRepository = {
  async isOptedOut(userId: string): Promise<boolean> {
    const db = await getDb()
    const rows = await db
      .select({ userId: weeklyEmailOptOut.userId })
      .from(weeklyEmailOptOut)
      .where(eq(weeklyEmailOptOut.userId, userId))
      .limit(1)
    return rows.length > 0
  },

  /** Repeating it, or naming somebody who no longer exists, changes nothing. */
  async optOut(userId: string): Promise<void> {
    const db = await getDb()
    await db.execute(sql`
      INSERT INTO ${weeklyEmailOptOut} (user_id)
      SELECT u.id FROM ${user} u WHERE u.id = ${userId}
      ON CONFLICT DO NOTHING
    `)
  },

  async optIn(userId: string): Promise<void> {
    const db = await getDb()
    await db.delete(weeklyEmailOptOut).where(eq(weeklyEmailOptOut.userId, userId))
  },

  /**
   * The next organizations in this week's order, with recorded history in the week and somebody
   * who has not got their email yet.
   */
  async listOrganizations(
    weekStart: Date,
    weekEnd: Date,
    afterTurn: string,
    limit: number
  ): Promise<WeeklyEmailTurn[]> {
    const db = await getDb()
    const result = await db.execute<{ id: string; name: string; slug: string; turn: string }>(sql`
      SELECT org.id, org.name, org.slug, turn
      FROM ${organization} org
      CROSS JOIN LATERAL (
        SELECT ${turnOf(weekStart, sql`org.id`, sql`d.organization_id = org.id`)} COLLATE "C" AS turn
      ) turns
      WHERE turn > ${afterTurn} AND org.id NOT LIKE ${DEMO_ID_PATTERN}
        AND EXISTS (
          SELECT 1 FROM ${redisConnection} c
          WHERE c.organization_id = org.id AND ${isMonitored}
            AND EXISTS (
              SELECT 1 FROM ${queueHistory} h
              WHERE h.connection_id = c.id AND h.resolution_minutes = 60
                AND h.captured_at >= ${time(weekStart)} AND h.captured_at < ${time(weekEnd)}
            )
        )
        AND EXISTS (
          SELECT 1 FROM ${member} m JOIN ${user} u ON u.id = m.user_id
          WHERE m.organization_id = org.id AND ${mayReceive(weekStart)}
        )
      ORDER BY turn
      LIMIT ${limit}
    `)
    return result.rows
  },

  async listRecipientIds(organizationId: string, weekStart: Date, limit: number) {
    const db = await getDb()
    const result = await db.execute<{ user_id: string }>(sql`
      SELECT u.id AS user_id
      FROM ${user} u
      WHERE EXISTS (
        SELECT 1 FROM ${member} m
        WHERE m.organization_id = ${organizationId} AND m.user_id = u.id AND ${mayReceive(weekStart)}
      )
      ORDER BY ${turnOf(
        weekStart,
        sql`u.id`,
        sql`d.organization_id = ${organizationId} AND d.user_id = u.id`
      )} COLLATE "C"
      LIMIT ${limit}
    `)
    return result.rows.map((row) => row.user_id)
  },

  /**
   * Reserves one email. Null when somebody else has it, the person may no longer get it, or this
   * process does not own the background jobs anymore. The limit counts every reserved email of the
   * week, whoever reserved it, because each may have cost a part of the provider's quota.
   */
  async claim(
    organizationId: string,
    userId: string,
    weekStart: Date,
    weeklyLimit: number,
    fence?: BackgroundFence | null
  ): Promise<WeeklyEmailRecipient | 'limit_reached' | null> {
    const db = await getDb()
    return db.transaction(async (tx) => {
      // One at a time, or two processes could both take the last one.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('weekly_email_delivery'))`)
      const counted = await tx.execute<{ taken: number }>(sql`
        SELECT count(*)::int AS taken FROM ${weeklyEmailDelivery}
        WHERE week_start = ${time(weekStart)}
      `)
      if ((counted.rows[0]?.taken ?? 0) >= weeklyLimit) return 'limit_reached'
      const result = await tx.execute<{ user_id: string; email: string }>(sql`
        WITH eligible AS (
          SELECT DISTINCT u.id, u.email
          FROM ${member} m JOIN ${user} u ON u.id = m.user_id
          WHERE m.organization_id = ${organizationId} AND u.id = ${userId}
            AND ${mayReceive(weekStart)} AND ${ownsBackgroundWorkSql(fence)}
        ), claimed AS (
          INSERT INTO ${weeklyEmailDelivery} (organization_id, user_id, week_start)
          SELECT ${organizationId}::text, eligible.id, ${time(weekStart)} FROM eligible
          ON CONFLICT DO NOTHING
          RETURNING user_id
        )
        SELECT claimed.user_id, eligible.email
        FROM claimed JOIN eligible ON eligible.id = claimed.user_id
      `)
      const row = result.rows[0]
      return row ? { userId: row.user_id, email: row.email } : null
    })
  },

  async finish(
    organizationId: string,
    userId: string,
    weekStart: Date,
    status: 'sent' | 'failed'
  ): Promise<void> {
    const db = await getDb()
    await db
      .update(weeklyEmailDelivery)
      .set({ status })
      .where(isDelivery(organizationId, userId, weekStart))
  },

  /** Only for an email that the provider certainly did not accept. */
  async release(organizationId: string, userId: string, weekStart: Date): Promise<void> {
    const db = await getDb()
    await db.delete(weeklyEmailDelivery).where(isDelivery(organizationId, userId, weekStart))
  },

  async deleteOlderThan(cutoff: Date): Promise<void> {
    const db = await getDb()
    await db.delete(weeklyEmailDelivery).where(lt(weeklyEmailDelivery.weekStart, cutoff))
  },

  async listConnections(organizationId: string, limit: number) {
    const db = await getDb()
    const result = await db.execute<{ id: string; name: string; total: number }>(sql`
      SELECT c.id, c.name, count(*) OVER ()::int AS total
      FROM ${redisConnection} c
      WHERE c.organization_id = ${organizationId} AND ${isMonitored}
      ORDER BY c.name, c.id
      LIMIT ${limit}
    `)
    return result.rows
  },

  /** Without suspended connections: nothing checks them, so their incidents would stay open. */
  async countIncidents(organizationId: string, from: Date, to: Date) {
    const db = await getDb()
    const within = (column: SQL) => sql`${column} >= ${time(from)} AND ${column} < ${time(to)}`
    const result = await db.execute<{ opened: number; resolved: number; open: number }>(sql`
      SELECT count(*) FILTER (WHERE ${within(sql`fired_at`)})::int AS opened,
        count(*) FILTER (WHERE status = 'resolved' AND ${within(sql`resolved_at`)})::int AS resolved,
        count(*) FILTER (WHERE status = 'firing')::int AS open
      FROM ${alertEvent}
      WHERE organization_id = ${organizationId} AND status <> 'suppressed'
        AND NOT EXISTS (
          SELECT 1 FROM ${redisConnection} c
          WHERE c.id = connection_id AND c.unreachable_suspended_at IS NOT NULL
        )
    `)
    const row = result.rows[0]
    return { opened: row?.opened ?? 0, resolved: row?.resolved ?? 0, open: row?.open ?? 0 }
  },

  /**
   * Adds up a connection's history from `from` to `to`, and from `previousFrom` to `from`. All of
   * it happens inside the database: a week of 2,000 queues is megabytes, the answer is one line.
   * Only rows of the Redis that the connection pointed to last are used. Rows saying that Redis
   * refused to be read hold zeros that mean nothing, so only their time is added up.
   */
  async summarizeConnection(range: {
    connectionId: string
    resolutionMinutes: number
    from: Date
    to: Date
    previousFrom: Date | null
  }): Promise<WeeklyConnectionStats> {
    const db = await getDb()
    const part = (index: number) =>
      sql`coalesce(nullif(part[${sql.raw(String(index))}], ''), '0')::bigint`
    const nameOf = (key: SQL) => sql`(
      SELECT q.name FROM ${redisDiscoveredQueue} q
      WHERE q.connection_id = ${range.connectionId}::uuid
        AND left(translate(encode(sha256(convert_to(q.name, 'UTF8')), 'base64'), '+/', '-_'), 10) = ${key}
      LIMIT 1
    )`
    const result = await db.execute<{
      current: boolean
      readable: boolean
      refused_seconds: number
      totals: WeeklyConnectionPeriod
      worst: WeeklyWorstQueue[] | null
      longest_wait: WeeklyConnectionStats['longestWait']
    }>(sql`
      WITH history AS MATERIALIZED (
        SELECT captured_at >= ${time(range.from)} AS current, h.*,
          queue_count > 0 AND sampled_queues = 0 AS refused,
          last_value(source) OVER (
            ORDER BY captured_at ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
          ) AS last_source
        FROM ${queueHistory} h
        WHERE connection_id = ${range.connectionId}::uuid
          AND resolution_minutes = ${range.resolutionMinutes}
          AND captured_at >= ${time(range.previousFrom ?? range.from)}
          AND captured_at < ${time(range.to)}
      ), period AS (
        SELECT current, bool_or(NOT refused) AS readable,
          (coalesce(sum(sample_count) FILTER (WHERE refused), 0)
            * ${QUEUE_HISTORY_SAMPLE_MINUTES * 60}::int)::float8 AS refused_seconds,
          coalesce(sum(counted_seconds) FILTER (WHERE NOT refused), 0)::float8 AS counted,
          (max(waiting) FILTER (WHERE NOT refused))::float8 AS waiting,
          CASE WHEN sum(counted_seconds) FILTER (WHERE queue_count > sampled_queues AND NOT refused)
              > ${toleratedOf(sql`sum(counted_seconds) FILTER (WHERE NOT refused)`)}
            THEN max(queue_count - sampled_queues) FILTER (WHERE NOT refused) ELSE 0 END AS unread
        FROM history WHERE source = last_source GROUP BY current
      ), entry AS (
        SELECT current, key, sum(${part(5)})::float8 AS added, sum(${part(6)})::float8 AS completed,
          sum(${part(7)})::float8 AS failures, max(nullif(part[8], '')::bigint)::float8 AS oldest,
          sum(CASE WHEN part[12] = 'c' THEN counted_seconds
            ELSE greatest(${part(10)}, ${part(11)}) END)::float8 AS uncounted
        FROM (
          SELECT current, counted_seconds, key, string_to_array(value, ',') AS part
          FROM history CROSS JOIN LATERAL jsonb_each_text(queues)
          WHERE source = last_source AND value <> 'x'
        ) parts
        GROUP BY current, key
      ), queue AS (
        SELECT entry.*, uncounted <= ${toleratedOf(sql`period.counted`)} AS countable
        FROM entry JOIN period USING (current)
      )
      SELECT period.current, period.readable, period.refused_seconds, jsonb_build_object(
          'countedSeconds', period.counted,
          'peakWaiting', period.waiting, 'unreadQueues', period.unread,
          'uncountedQueues', count(queue.key) FILTER (WHERE NOT countable),
          'added', coalesce(sum(added), 0), 'completed', coalesce(sum(completed), 0),
          'failures', coalesce(sum(failures), 0),
          'countableCompleted', coalesce(sum(completed) FILTER (WHERE countable), 0),
          'countableFailures', coalesce(sum(failures) FILTER (WHERE countable), 0)
        ) AS totals,
        CASE WHEN period.current THEN (
          SELECT jsonb_agg(jsonb_build_object('name', ${nameOf(sql`top.key`)},
            'completed', completed, 'failures', failures, 'countable', countable
          ) ORDER BY failures DESC, key)
          FROM (
            SELECT * FROM queue WHERE current AND failures > 0 ORDER BY failures DESC, key LIMIT 3
          ) top
        ) END AS worst,
        CASE WHEN period.current THEN (
          SELECT jsonb_build_object('name', ${nameOf(sql`slowest.key`)}, 'seconds', oldest)
          FROM (
            SELECT * FROM queue WHERE current AND oldest IS NOT NULL
            ORDER BY oldest DESC, key LIMIT 1
          ) slowest
        ) END AS longest_wait
      FROM period LEFT JOIN queue ON queue.current = period.current
      GROUP BY period.current, period.readable, period.refused_seconds, period.counted,
        period.waiting, period.unread
    `)
    const current = result.rows.find((row) => row.current)
    const previous = result.rows.find((row) => !row.current)
    return {
      current: current?.readable ? current.totals : null,
      previous: previous?.readable ? previous.totals : null,
      worst: current?.worst ?? [],
      longestWait: current?.longest_wait ?? null,
      refusedSeconds: current?.refused_seconds ?? 0,
    }
  },
}

function isDelivery(organizationId: string, userId: string, weekStart: Date) {
  return and(
    eq(weeklyEmailDelivery.organizationId, organizationId),
    eq(weeklyEmailDelivery.userId, userId),
    eq(weeklyEmailDelivery.weekStart, weekStart)
  )
}
