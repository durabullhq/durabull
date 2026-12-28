import { type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { billingResourceSuspension } from '../db/schemas/billing/schema'
import { member, organization } from '../db/schemas/organization/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { user } from '../db/schemas/user/schema'
import { type BackgroundFence, ownsBackgroundWorkSql } from './background-lease'

const HOUR_MS = 60 * 60_000

/** A failure is written down at most this often, however often it is seen. */
const RECORD_INTERVAL_MS = HOUR_MS
/**
 * A connection nobody tried for 24 hours may have been back in between, so its outage restarts. The
 * last failure can be newer than the one written down, by up to the interval above.
 */
const MAX_UNOBSERVED_MS = 24 * HOUR_MS + RECORD_INTERVAL_MS
/** Only an outage seen this recently may lead to an email or a suspension. */
const FRESH_MS = 2 * RECORD_INTERVAL_MS

/** What a connection looks like that is not known to be down. For `redisConnectionRepository.update`. */
export const NO_OUTAGE = {
  unreachableSince: null,
  unreachableCheckedAt: null,
  unreachableWarnedAt: null,
  unreachableSuspendedAt: null,
} as const

export interface UnreachableConnection {
  id: string
  name: string
  environment: string | null
  organizationId: string
  organizationName: string
  organizationSlug: string
  since: Date
}

export interface OutageSuspension {
  id: string
  name: string
  organizationId: string
}

const time = (date: Date) => sql`${date.toISOString()}::timestamptz`

const ids = (values: string[]): SQL =>
  sql`(${sql.join(
    values.map((id) => sql`${id}::uuid`),
    sql`, `
  )})`

/** Alias `c`. */
const isStillDown = (now: Date) => sql`c.enabled
  AND c.unreachable_since IS NOT NULL
  AND c.unreachable_suspended_at IS NULL
  AND c.unreachable_checked_at >= ${time(new Date(now.getTime() - FRESH_MS))}`

/**
 * How long a connection's Redis has been unreachable, across restarts and deploys. An outage ends
 * with the first answer. A suspended connection is not tried any more, so only a person ends that.
 */
export const connectionOutageRepository = {
  async recordReached(connectionIds: string[]): Promise<void> {
    if (connectionIds.length === 0) return
    const db = await getDb()
    await db.execute(sql`
      UPDATE ${redisConnection} SET
        unreachable_since = NULL, unreachable_checked_at = NULL, unreachable_warned_at = NULL
      WHERE id IN ${ids(connectionIds)}
        AND unreachable_since IS NOT NULL AND unreachable_suspended_at IS NULL
    `)
  },

  async recordUnreachable(connectionIds: string[], now = new Date()): Promise<void> {
    if (connectionIds.length === 0) return
    const db = await getDb()
    const at = time(now)
    const continues = sql`unreachable_since IS NOT NULL
      AND unreachable_checked_at >= ${time(new Date(now.getTime() - MAX_UNOBSERVED_MS))}`
    await db.execute(sql`
      UPDATE ${redisConnection} SET
        unreachable_since = CASE WHEN ${continues} THEN unreachable_since ELSE ${at} END,
        unreachable_warned_at = CASE WHEN ${continues} THEN unreachable_warned_at END,
        unreachable_checked_at = ${at}
      WHERE id IN ${ids(connectionIds)}
        AND enabled AND unreachable_suspended_at IS NULL
        AND (
          unreachable_checked_at IS NULL
          OR unreachable_checked_at <= ${time(new Date(now.getTime() - RECORD_INTERVAL_MS))}
        )
    `)
  },

  /** Down since `downSince` or longer, and nobody was told yet. Those of one organization together. */
  async findToWarn(downSince: Date, now = new Date()): Promise<UnreachableConnection[]> {
    const db = await getDb()
    const result = await db.execute<{
      id: string
      name: string
      environment: string | null
      organization_id: string
      organization_name: string
      organization_slug: string
      since: string | Date
    }>(sql`
      SELECT c.id, c.name, c.environment, c.unreachable_since AS since,
        org.id AS organization_id, org.name AS organization_name, org.slug AS organization_slug
      FROM ${redisConnection} c JOIN ${organization} org ON org.id = c.organization_id
      WHERE ${isStillDown(now)}
        AND c.unreachable_warned_at IS NULL AND c.unreachable_since <= ${time(downSince)}
      ORDER BY org.id, c.unreachable_since, c.id
    `)
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      environment: row.environment,
      organizationId: row.organization_id,
      organizationName: row.organization_name,
      organizationSlug: row.organization_slug,
      since: new Date(row.since),
    }))
  },

  /** Verified owners and admins whose own access is not paused by the plan. */
  async listRecipients(organizationId: string, limit: number): Promise<string[]> {
    const db = await getDb()
    const result = await db.execute<{ email: string }>(sql`
      SELECT u.email FROM ${member} m JOIN ${user} u ON u.id = m.user_id
      WHERE m.organization_id = ${organizationId}
        AND string_to_array(replace(m.role, ' ', ''), ',') && ARRAY['owner', 'admin']
        AND u.email_verified
        AND NOT EXISTS (
          SELECT 1 FROM ${billingResourceSuspension} s
          WHERE s.resource_kind = 'member' AND s.resource_id = m.id
        )
      ORDER BY m.created_at, m.id
      LIMIT ${limit}
    `)
    return result.rows.map((row) => row.email)
  },

  /**
   * The time until the suspension starts here. Not for an outage that began while the email about an
   * earlier one was on its way.
   */
  async markWarned(
    outages: Pick<UnreachableConnection, 'id' | 'since'>[],
    now: Date,
    fence?: BackgroundFence | null
  ): Promise<void> {
    if (outages.length === 0) return
    const db = await getDb()
    const told = sql.join(
      outages.map(({ id, since }) => sql`(${id}::uuid, ${time(since)})`),
      sql`, `
    )
    await db.execute(sql`
      UPDATE ${redisConnection} c SET unreachable_warned_at = ${time(now)}
      WHERE (c.id, c.unreachable_since) IN (${told}) AND ${isStillDown(now)}
        AND c.unreachable_warned_at IS NULL AND ${ownsBackgroundWorkSql(fence)}
    `)
  },

  /** Suspends what is still down although its people were told at `warnedBefore` or earlier. */
  async suspendDue(
    warnedBefore: Date,
    now: Date,
    fence?: BackgroundFence | null
  ): Promise<OutageSuspension[]> {
    const db = await getDb()
    const result = await db.execute<{ id: string; name: string; organization_id: string }>(sql`
      UPDATE ${redisConnection} c SET unreachable_suspended_at = ${time(now)}
      WHERE ${isStillDown(now)}
        AND c.unreachable_warned_at <= ${time(warnedBefore)} AND ${ownsBackgroundWorkSql(fence)}
      RETURNING c.id, c.name, c.organization_id
    `)
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      organizationId: row.organization_id,
    }))
  },

  /** Takes back a suspension from `suspendedAt`, because Redis answered while it was written. */
  async undoSuspension(connectionIds: string[], suspendedAt: Date): Promise<void> {
    if (connectionIds.length === 0) return
    const db = await getDb()
    await db.execute(sql`
      UPDATE ${redisConnection} SET unreachable_since = NULL, unreachable_checked_at = NULL,
        unreachable_warned_at = NULL, unreachable_suspended_at = NULL
      WHERE id IN ${ids(connectionIds)} AND unreachable_suspended_at = ${time(suspendedAt)}
    `)
  },

  async findSuspendedIds(): Promise<string[]> {
    const db = await getDb()
    const result = await db.execute<{ id: string }>(
      sql`SELECT id FROM ${redisConnection} WHERE unreachable_suspended_at IS NOT NULL`
    )
    return result.rows.map((row) => row.id)
  },
}
