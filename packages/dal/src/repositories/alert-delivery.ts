import { and, asc, desc, eq, inArray, or, type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import {
  type AlertDeliveryChannelType,
  type AlertDeliveryStatus,
  alertDelivery,
} from '../db/schemas/alert-delivery/schema'
import type { AlertDelivery } from '../db/schemas/alert-delivery/types'
import { alertEvent } from '../db/schemas/alert-event/schema'
import type { AlertEvent } from '../db/schemas/alert-event/types'
import { type BackgroundFence, ownsBackgroundWorkSql } from './background-lease'
import { customersFirst } from './customers-first'

/** A claim older than this is taken to be abandoned, and another process may claim the row. */
export const STALE_CLAIM_MS = 10 * 60 * 1000

function toNumber(value: number | string | bigint | null | undefined): number {
  if (value === null || value === undefined) return 0
  return Number(value)
}

export function rowsFromExecute<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (
    typeof result === 'object' &&
    result !== null &&
    Array.isArray((result as { rows?: unknown[] }).rows)
  ) {
    return (result as { rows: T[] }).rows
  }
  return []
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value
  if (typeof value === 'string') return new Date(value)
  return null
}

function normalizeAlertDeliveryRow(row: AlertDelivery): AlertDelivery {
  return {
    ...row,
    createdAt: toDate(row.createdAt) ?? row.createdAt,
    updatedAt: toDate(row.updatedAt) ?? row.updatedAt,
    nextRetryAt: toDate(row.nextRetryAt) ?? row.nextRetryAt,
    claimedAt: toDate(row.claimedAt) ?? row.claimedAt,
  }
}

type Transaction = Parameters<Parameters<Awaited<ReturnType<typeof getDb>>['transaction']>[0]>[0]

/**
 * Whoever changes several incidents in a transaction locks all of them here first. One order for
 * everybody, or two that overlap wait for each other and Postgres aborts one of them.
 */
export function lockAlertEvents(tx: Transaction, where: SQL | undefined) {
  return tx
    .select({
      id: alertEvent.id,
      ruleId: alertEvent.alertRuleId,
      status: alertEvent.status,
      context: alertEvent.context,
    })
    .from(alertEvent)
    .where(where)
    .orderBy(asc(alertEvent.id))
    .for('update')
}

const announcedWith = (carrierId: string) =>
  and(eq(alertEvent.status, 'firing'), sql`${alertEvent.context}->>'announcedWith' = ${carrierId}`)

const carriesOthers = (context: unknown): boolean =>
  Boolean((context as Record<string, unknown> | null)?.alsoFiredFor)

/**
 * Locks the incident of a delivery before the delivery itself, matching cascading deletion's
 * parent-to-child order, and with it the incidents that share its message.
 */
async function lockForDelivery(tx: Transaction, deliveryId: string) {
  const [event] = await tx
    .select({ id: alertEvent.id, ruleId: alertEvent.alertRuleId, context: alertEvent.context })
    .from(alertDelivery)
    .innerJoin(alertEvent, eq(alertEvent.id, alertDelivery.alertEventId))
    .where(eq(alertDelivery.id, deliveryId))
    .limit(1)
  if (!event) return null
  const isCarrier = carriesOthers(event.context)
  await lockAlertEvents(
    tx,
    isCarrier
      ? and(
          eq(alertEvent.alertRuleId, event.ruleId),
          or(eq(alertEvent.id, event.id), announcedWith(event.id))
        )
      : eq(alertEvent.id, event.id)
  )
  return { id: event.id, isCarrier }
}

/** Starts the sentence that a shared message adds to the summary of its carrier. */
export const ALSO_FIRED_FOR = '. The rule also fired for '

/**
 * Incidents that share the message of `carrierId` are open for announcement again once that message
 * is sure to miss a channel: its delivery failed for good, or the carrier has resolved first. One
 * that is being sent right now is waited for; its outcome leads here again. The channels that did
 * get the message are noted, so that only the others get more. A channel that is still being
 * retried, or added later, hears of the incidents from their own messages, so the carrier speaks
 * for itself again.
 */
export async function releaseAnnouncedWith(tx: Transaction, carrierId: string): Promise<void> {
  const [found] = await tx
    .select({ ruleId: alertEvent.alertRuleId, context: alertEvent.context })
    .from(alertEvent)
    .where(eq(alertEvent.id, carrierId))
  if (!found || !carriesOthers(found.context)) return
  // Of two deliveries that end at once, the second has to see the first.
  const locked = await lockAlertEvents(
    tx,
    and(
      eq(alertEvent.alertRuleId, found.ruleId),
      or(eq(alertEvent.id, carrierId), announcedWith(carrierId))
    )
  )
  const carrier = locked.find(({ id }) => id === carrierId)
  const covered = locked.filter(({ id }) => id !== carrierId).map(({ id }) => id)
  if (!carrier || covered.length === 0) return

  // A claim does not lock the incident. With the rows locked, whoever sends one next reads the text
  // as it is after this, and a claim made just before is seen here.
  const deliveries = await tx
    .select()
    .from(alertDelivery)
    .where(eq(alertDelivery.alertEventId, carrierId))
    .orderBy(asc(alertDelivery.id))
    .for('update')
  if (deliveries.some(({ status }) => status === 'claimed')) return
  const arrived = deliveries.filter(({ status }) => status === 'delivered')
  const lost = deliveries.filter((row) => row.status === 'failed' && row.nextRetryAt === null)
  if (deliveries.length > 0) {
    if (arrived.length === deliveries.length) return
    if (carrier.status === 'firing' && lost.length === 0) return
  }

  if (carrier.status === 'firing') {
    await tx
      .update(alertEvent)
      .set({
        summary: sql`split_part(${alertEvent.summary}, ${ALSO_FIRED_FOR}, 1)`,
        context: sql`${alertEvent.context} - 'alsoFiredFor' - 'alsoFiredQueues'`,
        updatedAt: new Date(),
      })
      .where(eq(alertEvent.id, carrierId))
  }

  const [pages, messages] = [arrived.filter(isPagerDuty), arrived.filter((d) => !isPagerDuty(d))]
  // An unclear attempt may have opened a page that a resolved carrier kept open for them. It is
  // not theirs any more.
  if (
    carrier.status === 'resolved' &&
    deliveries.some(
      (delivery) =>
        delivery.status !== 'delivered' && delivery.providerMetadata?.pagerDutyState === 'open'
    )
  ) {
    await tx.update(alertEvent).set(rearmedResolution()).where(eq(alertEvent.id, carrierId))
  }
  await tx
    .update(alertEvent)
    .set({
      notificationSentAt: null,
      context: sql`${alertEvent.context} - 'announcedWith'`,
      updatedAt: new Date(),
    })
    .where(inArray(alertEvent.id, covered))
  if (arrived.length === 0) return
  // Only what names the channel. The issue, thread or link belongs to the carrier: resolving
  // these incidents must not touch it. Secrets have no business here either.
  const channelOf = ({ providerMetadata }: AlertDelivery) =>
    Object.fromEntries(
      ['type', 'destinationId', 'destinationName', 'resolvedType'].flatMap((key) =>
        providerMetadata?.[key] === undefined ? [] : [[key, providerMetadata[key]]]
      )
    )
  await tx
    .insert(alertDelivery)
    .values(
      covered.flatMap((alertEventId) => [
        ...messages.map((delivery) => ({
          alertEventId,
          organizationId: delivery.organizationId,
          channelType: delivery.channelType,
          target: delivery.target,
          status: 'delivered' as const,
          providerMetadata: { ...channelOf(delivery), announcedWith: carrierId },
        })),
        // PagerDuty has one page for all of them. It stays open for these, so they need no other.
        ...pages.map((delivery) => ({
          alertEventId,
          organizationId: delivery.organizationId,
          channelType: delivery.channelType,
          target: delivery.target,
          status: 'failed' as const,
          lastError:
            'Not paged on its own: this rule fired for many queues at once, and one page stands for them. It stays open until all of them have recovered.',
          providerMetadata: {
            ...channelOf(delivery),
            pagerDutyState: 'left_out',
            pagerDutySummaryEventId: carrierId,
          },
        })),
      ])
    )
    .onConflictDoNothing()
}

const isPagerDuty = (delivery: AlertDelivery): boolean =>
  delivery.providerMetadata?.resolvedType === 'pagerduty'

export interface AlertDeliveryInput {
  alertEventId: string
  organizationId: string
  channelType: AlertDeliveryChannelType
  target: string
  providerMetadata?: Record<string, unknown>
}

type ProviderMetadataChange = (current: Record<string, unknown>) => Record<string, unknown>

async function changeProviderMetadata(
  id: string,
  change: ProviderMetadataChange,
  condition?: SQL
): Promise<Record<string, unknown> | null> {
  const db = await getDb()
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ providerMetadata: alertDelivery.providerMetadata })
      .from(alertDelivery)
      .where(and(eq(alertDelivery.id, id), condition))
      .for('update')
    if (!row) return null
    const providerMetadata = change(row.providerMetadata ?? {})
    await tx
      .update(alertDelivery)
      .set({ providerMetadata, updatedAt: new Date() })
      .where(eq(alertDelivery.id, id))
    return providerMetadata
  })
}

/** What a release without PagerDuty support leaves behind. */
function refusedAsUnknownPagerDuty(): SQL {
  return sql`(${alertDelivery.channelType} = 'destination'
    AND ${alertDelivery.status} = 'failed'
    AND ${alertDelivery.nextRetryAt} IS NULL
    AND ${alertDelivery.lastError} LIKE '%has an unknown type: pagerduty')`
}

/** The PagerDuty repairs look at this many of the newest alerts, however many there are. */
const REPAIR_ALERTS = 20_000

/**
 * Deliveries matching `condition`, with their alert, among the newest alerts of the last `days`.
 * The alerts come from the index on `fired_at` and each one's deliveries from the index on the
 * alert. LATERAL with OFFSET 0 keeps Postgres to that order: left to choose, it reads every
 * delivery there is.
 */
function recentDeliveries(input: {
  days: number
  limit: number
  status: AlertEvent['status']
  condition: SQL
}): SQL {
  const since = new Date(Date.now() - input.days * 24 * 60 * 60_000)
  return sql`(
    SELECT candidate.id AS alert_event_id, page.id AS delivery_id
    FROM (
      SELECT id, status, fired_at FROM ${alertEvent}
      WHERE fired_at >= ${since}
      ORDER BY fired_at DESC
      LIMIT ${REPAIR_ALERTS}
    ) AS candidate
    CROSS JOIN LATERAL (
      SELECT ${alertDelivery.id} AS id FROM ${alertDelivery}
      WHERE ${alertDelivery.alertEventId} = candidate.id AND ${input.condition}
      OFFSET 0
    ) AS page
    WHERE candidate.status = ${input.status}
    ORDER BY candidate.fired_at DESC
    LIMIT ${input.limit}
  )`
}

function rearmedResolution() {
  const now = new Date()
  return {
    linearResolutionSyncPending: true,
    linearResolutionSyncClaimToken: null,
    linearResolutionSyncClaimedAt: null,
    linearResolutionRetryAt: now,
    linearResolutionAttempts: 0,
    updatedAt: now,
  }
}

export const alertDeliveryRepository = {
  async enqueueMany(inputs: AlertDeliveryInput[]): Promise<AlertDelivery[]> {
    if (inputs.length === 0) return []
    const db = await getDb()

    return db
      .insert(alertDelivery)
      .values(
        inputs.map((input) => ({
          alertEventId: input.alertEventId,
          organizationId: input.organizationId,
          channelType: input.channelType,
          target: input.target,
          providerMetadata: input.providerMetadata ?? {},
        }))
      )
      .onConflictDoNothing()
      .returning()
  },

  async listByEvent(alertEventId: string): Promise<AlertDelivery[]> {
    const db = await getDb()
    return db
      .select()
      .from(alertDelivery)
      .where(eq(alertDelivery.alertEventId, alertEventId))
      .orderBy(asc(alertDelivery.createdAt))
  },

  /** `fence` limits the claim to the owner of the background jobs, see `claimDue`. */
  async claimDueForEvent(
    alertEventId: string,
    limit = 20,
    fence?: BackgroundFence | null
  ): Promise<AlertDelivery[]> {
    const db = await getDb()
    const now = new Date()
    const staleClaimCutoff = new Date(now.getTime() - STALE_CLAIM_MS)

    const result = await db.execute(sql`
      UPDATE ${alertDelivery} AS delivery
      SET
        status = 'claimed',
        claimed_at = ${now},
        updated_at = ${now}
      WHERE delivery.id IN (
        SELECT candidate.id
        FROM ${alertDelivery} AS candidate
        WHERE ${ownsBackgroundWorkSql(fence)}
          AND candidate.alert_event_id = ${alertEventId}
          AND (
            candidate.status = 'pending'
            OR (
              candidate.status = 'failed'
              AND candidate.next_retry_at IS NOT NULL
            )
            OR (
              candidate.status = 'claimed'
              AND candidate.claimed_at <= ${staleClaimCutoff}
            )
          )
          AND (
            candidate.next_retry_at IS NULL
            OR candidate.next_retry_at <= ${now}
          )
        ORDER BY candidate.created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        delivery.id,
        delivery.created_at AS "createdAt",
        delivery.updated_at AS "updatedAt",
        delivery.alert_event_id AS "alertEventId",
        delivery.organization_id AS "organizationId",
        delivery.channel_type AS "channelType",
        delivery.target,
        delivery.status,
        delivery.attempt_count AS "attemptCount",
        delivery.next_retry_at AS "nextRetryAt",
        delivery.claimed_at AS "claimedAt",
        delivery.last_error AS "lastError",
        delivery.provider_metadata AS "providerMetadata",
        delivery.external_id AS "externalId",
        delivery.external_identifier AS "externalIdentifier",
        delivery.external_url AS "externalUrl"
    `)

    return rowsFromExecute<AlertDelivery>(result).map(normalizeAlertDeliveryRow)
  },

  async claimById(deliveryId: string, alertEventId: string): Promise<AlertDelivery[]> {
    const db = await getDb()
    const now = new Date()
    const staleClaimCutoff = new Date(now.getTime() - STALE_CLAIM_MS)

    const result = await db.execute(sql`
      UPDATE ${alertDelivery} AS delivery
      SET
        status = 'claimed',
        claimed_at = ${now},
        updated_at = ${now}
      WHERE delivery.id IN (
        SELECT candidate.id
        FROM ${alertDelivery} AS candidate
        WHERE candidate.id = ${deliveryId}
          AND candidate.alert_event_id = ${alertEventId}
          AND (
            candidate.status = 'pending'
            OR (
              candidate.status = 'failed'
              AND candidate.next_retry_at IS NOT NULL
            )
            OR (
              candidate.status = 'claimed'
              AND candidate.claimed_at <= ${staleClaimCutoff}
            )
          )
          AND (
            candidate.next_retry_at IS NULL
            OR candidate.next_retry_at <= ${now}
          )
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        delivery.id,
        delivery.created_at AS "createdAt",
        delivery.updated_at AS "updatedAt",
        delivery.alert_event_id AS "alertEventId",
        delivery.organization_id AS "organizationId",
        delivery.channel_type AS "channelType",
        delivery.target,
        delivery.status,
        delivery.attempt_count AS "attemptCount",
        delivery.next_retry_at AS "nextRetryAt",
        delivery.claimed_at AS "claimedAt",
        delivery.last_error AS "lastError",
        delivery.provider_metadata AS "providerMetadata",
        delivery.external_id AS "externalId",
        delivery.external_identifier AS "externalIdentifier",
        delivery.external_url AS "externalUrl"
    `)

    return rowsFromExecute<AlertDelivery>(result).map(normalizeAlertDeliveryRow)
  },

  /**
   * Claims deliveries for the background sweep. With a `fence`, a process that has lost the
   * jobs to another one gets nothing, however late its statement arrives.
   */
  async claimDue(limit = 50, fence?: BackgroundFence | null): Promise<AlertDelivery[]> {
    const db = await getDb()
    const now = new Date()
    const staleClaimCutoff = new Date(now.getTime() - STALE_CLAIM_MS)

    const result = await db.execute(sql`
      UPDATE ${alertDelivery} AS delivery
      SET
        status = 'claimed',
        claimed_at = ${now},
        updated_at = ${now}
      WHERE delivery.id IN (
        SELECT candidate.id
        FROM ${alertDelivery} AS candidate
        WHERE ${ownsBackgroundWorkSql(fence)}
          AND (
            candidate.status = 'pending'
            OR (
              candidate.status = 'failed'
              AND candidate.next_retry_at IS NOT NULL
            )
            OR (
              candidate.status = 'claimed'
              AND candidate.claimed_at <= ${staleClaimCutoff}
            )
          )
          AND (
            candidate.next_retry_at IS NULL
            OR candidate.next_retry_at <= ${now}
          )
        ORDER BY ${customersFirst(sql`candidate.organization_id`)}, candidate.created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        delivery.id,
        delivery.created_at AS "createdAt",
        delivery.updated_at AS "updatedAt",
        delivery.alert_event_id AS "alertEventId",
        delivery.organization_id AS "organizationId",
        delivery.channel_type AS "channelType",
        delivery.target,
        delivery.status,
        delivery.attempt_count AS "attemptCount",
        delivery.next_retry_at AS "nextRetryAt",
        delivery.claimed_at AS "claimedAt",
        delivery.last_error AS "lastError",
        delivery.provider_metadata AS "providerMetadata",
        delivery.external_id AS "externalId",
        delivery.external_identifier AS "externalIdentifier",
        delivery.external_url AS "externalUrl"
    `)

    return rowsFromExecute<AlertDelivery>(result).map(normalizeAlertDeliveryRow)
  },

  /**
   * Hands a claimed delivery that was not attempted back, so the next owner can send it right
   * away instead of after the claim has gone stale.
   */
  async releaseClaim(id: string, expectedClaimedAt: Date): Promise<boolean> {
    const db = await getDb()
    const rows = await db
      .update(alertDelivery)
      .set({ status: 'pending', claimedAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(alertDelivery.id, id),
          eq(alertDelivery.status, 'claimed'),
          eq(alertDelivery.claimedAt, expectedClaimedAt)
        )
      )
      .returning({ id: alertDelivery.id })
    return rows.length > 0
  },

  /**
   * Resets a failed or stuck delivery so the next processing pass will pick it
   * up again. Scoped to its event for authorization and refuses to re-send an
   * already delivered row (which would create a duplicate downstream issue).
   */
  async resetForRetry(deliveryId: string, alertEventId: string): Promise<AlertDelivery | null> {
    const db = await getDb()
    const now = new Date()
    const rows = await db
      .update(alertDelivery)
      .set({
        status: 'pending',
        claimedAt: null,
        nextRetryAt: null,
        updatedAt: now,
        // PagerDuty pages are given up after some days, counted from the last retry by hand.
        providerMetadata: sql`CASE
          WHEN ${alertDelivery.providerMetadata}->>'resolvedType' = 'pagerduty' THEN
            (CASE
              WHEN ${alertDelivery.providerMetadata}->>'pagerDutyState' = 'left_out'
                THEN ${alertDelivery.providerMetadata} - 'pagerDutyState'
              ELSE ${alertDelivery.providerMetadata}
            END) || jsonb_build_object('pagerDutyRetriedAt', ${now.toISOString()}::text)
          ELSE ${alertDelivery.providerMetadata}
        END`,
      })
      .where(
        and(
          eq(alertDelivery.id, deliveryId),
          eq(alertDelivery.alertEventId, alertEventId),
          sql`${alertDelivery.status} IN ('failed', 'claimed')`
        )
      )
      .returning()

    return rows[0] ? normalizeAlertDeliveryRow(rows[0]) : null
  },

  /**
   * Stores what an attempt is about to do, while the claim is held and the incident is open.
   * Null means the attempt must not go ahead. `change` gets the stored metadata, which another
   * attempt may have written since this one read the row.
   */
  async recordAttempt(
    id: string,
    expectedClaimedAt: Date,
    change: ProviderMetadataChange
  ): Promise<Record<string, unknown> | null> {
    return changeProviderMetadata(
      id,
      change,
      and(
        eq(alertDelivery.status, 'claimed'),
        eq(alertDelivery.claimedAt, expectedClaimedAt),
        sql`EXISTS (
          SELECT 1 FROM ${alertEvent}
          WHERE ${alertEvent.id} = ${alertDelivery.alertEventId}
            AND ${alertEvent.status} = 'firing'
        )`
      )
    )
  },

  /**
   * Changes the metadata whoever holds the claim now. `change` runs under the row lock and must
   * touch only what the caller owns.
   */
  async updateProviderMetadata(
    id: string,
    change: ProviderMetadataChange
  ): Promise<Record<string, unknown> | null> {
    return changeProviderMetadata(id, change)
  },

  async findByEventAndTarget(
    alertEventId: string,
    channelType: AlertDeliveryChannelType,
    target: string
  ): Promise<AlertDelivery | null> {
    const db = await getDb()
    const [row] = await db
      .select()
      .from(alertDelivery)
      .where(
        and(
          eq(alertDelivery.alertEventId, alertEventId),
          eq(alertDelivery.channelType, channelType),
          eq(alertDelivery.target, target)
        )
      )
      .limit(1)
    return row ?? null
  },

  /**
   * Queues pages, and records those that are left out with the reason. Rows that exist already
   * stay as they are, unless a release without PagerDuty support refused them.
   */
  async writePagerDutyDeliveries(
    rows: Array<
      Pick<AlertDelivery, 'alertEventId' | 'organizationId' | 'target'> & {
        providerMetadata: Record<string, unknown>
        /** Set for a page that is not sent. */
        leftOutReason?: string
      }
    >
  ): Promise<void> {
    if (rows.length === 0) return
    const db = await getDb()
    await db.transaction(async (tx) => {
      // Every new row locks its incident too.
      await lockAlertEvents(
        tx,
        inArray(
          alertEvent.id,
          rows.map((row) => row.alertEventId)
        )
      )
      await tx
        .insert(alertDelivery)
        .values(
          rows.map(({ leftOutReason, ...row }) => ({
            ...row,
            channelType: 'destination' as const,
            status: leftOutReason ? ('failed' as const) : ('pending' as const),
            lastError: leftOutReason ?? null,
          }))
        )
        .onConflictDoUpdate({
          target: [alertDelivery.alertEventId, alertDelivery.channelType, alertDelivery.target],
          set: {
            status: sql`excluded.status`,
            lastError: sql`excluded.last_error`,
            providerMetadata: sql`excluded.provider_metadata`,
            nextRetryAt: null,
            claimedAt: null,
            updatedAt: new Date(),
          },
          setWhere: refusedAsUnknownPagerDuty(),
        })
    })
  },

  /**
   * Hands a summary page that PagerDuty never accepted to another alert it covers, because its own
   * alert was resolved. False if that alert cannot take it.
   */
  async movePagerDutySummary(input: {
    fromId: string
    toEventId: string
    target: string
    /** Null when only this one alert is left: it then gets a normal page. */
    summary: Record<string, unknown> | null
    coveredEventIds: string[]
    /** Tells the covered alerts where their page is now. */
    coveredReason: string
  }): Promise<boolean> {
    const db = await getDb()
    return db.transaction(async (tx) => {
      // Its resolution must see the summary, so that it can hand it on again.
      const locked = await lockAlertEvents(
        tx,
        inArray(alertEvent.id, [input.toEventId, ...input.coveredEventIds])
      )
      if (locked.find(({ id }) => id === input.toEventId)?.status !== 'firing') return false
      const now = new Date()
      const summary = input.summary
        ? sql` || jsonb_build_object('pagerDutySummary', ${JSON.stringify(input.summary)}::jsonb)`
        : sql``
      const taken = await tx
        .update(alertDelivery)
        .set({
          status: 'pending',
          lastError: null,
          nextRetryAt: null,
          providerMetadata: sql`(${alertDelivery.providerMetadata} - 'pagerDutyState' - 'pagerDutySummaryEventId')
            -- A page that starts now gets its full time to be delivered.
            || jsonb_build_object('pagerDutyRetriedAt', ${now.toISOString()}::text)${summary}`,
          updatedAt: now,
        })
        .where(
          and(
            eq(alertDelivery.alertEventId, input.toEventId),
            eq(alertDelivery.target, input.target),
            eq(alertDelivery.status, 'failed'),
            sql`${alertDelivery.providerMetadata}->>'pagerDutyState' = 'left_out'`
          )
        )
        .returning({ id: alertDelivery.id })
      if (taken.length === 0) return false
      if (input.coveredEventIds.length > 0) {
        await tx
          .update(alertDelivery)
          .set({
            providerMetadata: sql`${alertDelivery.providerMetadata} || jsonb_build_object('pagerDutySummaryEventId', ${input.toEventId}::text)`,
            lastError: sql`CASE
              WHEN ${alertDelivery.providerMetadata}->>'pagerDutyState' = 'left_out'
                THEN ${input.coveredReason}
              ELSE ${alertDelivery.lastError}
            END`,
            updatedAt: now,
          })
          .where(
            and(
              inArray(alertDelivery.alertEventId, input.coveredEventIds),
              eq(alertDelivery.target, input.target)
            )
          )
      }
      await tx
        .update(alertDelivery)
        .set({
          providerMetadata: sql`${alertDelivery.providerMetadata} - 'pagerDutySummary'`,
          updatedAt: now,
        })
        .where(eq(alertDelivery.id, input.fromId))
      return true
    })
  },

  /** Has the PagerDuty incidents of an alert closed (again), if the alert is resolved. */
  async rearmPagerDutyResolution(alertEventId: string): Promise<void> {
    const db = await getDb()
    await db
      .update(alertEvent)
      .set(rearmedResolution())
      .where(and(eq(alertEvent.id, alertEventId), eq(alertEvent.status, 'resolved')))
  },

  /**
   * The same for every alert whose PagerDuty incident is still marked open. A release that does
   * not know PagerDuty (the previous one during a deploy, or after a rollback) finishes the
   * cleanup of such alerts without closing the incident.
   */
  async rearmPagerDutyResolutions(days = 30, limit = 500): Promise<number> {
    const db = await getDb()
    const open = recentDeliveries({
      days,
      limit,
      status: 'resolved',
      condition: sql`${alertDelivery.channelType} = 'destination'
        AND ${alertDelivery.providerMetadata}->>'pagerDutyState' = 'open'`,
    })
    return db.transaction(async (tx) => {
      const events = await lockAlertEvents(
        tx,
        and(
          sql`${alertEvent.id} IN (SELECT alert_event_id FROM ${open} AS repair)`,
          eq(alertEvent.linearResolutionSyncPending, false)
        )
      )
      if (events.length === 0) return 0
      await tx
        .update(alertEvent)
        .set(rearmedResolution())
        .where(
          inArray(
            alertEvent.id,
            events.map(({ id }) => id)
          )
        )
      return events.length
    })
  },

  /**
   * Pages that such a release gave up on because it did not know the destination type, newest
   * first, for alerts that are still firing. A page is worth sending for seven days.
   */
  async findRefusedPagerDutyDeliveries(
    days = 7,
    limit = 500
  ): Promise<Array<{ delivery: AlertDelivery; event: AlertEvent }>> {
    const db = await getDb()
    const refused = recentDeliveries({
      days,
      limit,
      status: 'firing',
      condition: refusedAsUnknownPagerDuty(),
    })
    return db
      .select({ delivery: alertDelivery, event: alertEvent })
      .from(alertDelivery)
      .innerJoin(alertEvent, eq(alertEvent.id, alertDelivery.alertEventId))
      .where(sql`${alertDelivery.id} IN (SELECT delivery_id FROM ${refused} AS repair)`)
      .orderBy(desc(alertEvent.firedAt))
  },

  async markDelivered(
    id: string,
    metadata: {
      externalId?: string | null
      externalIdentifier?: string | null
      externalUrl?: string | null
      providerMetadata?: Record<string, unknown>
    } = {},
    expectedClaimedAt: Date
  ): Promise<boolean> {
    const db = await getDb()
    return db.transaction(async (tx) => {
      // Serialize with resolution before publishing the issue reference.
      const event = await lockForDelivery(tx, id)
      if (!event) return false
      const now = new Date()
      const [delivered] = await tx
        .update(alertDelivery)
        .set({
          status: 'delivered',
          claimedAt: null,
          nextRetryAt: null,
          lastError: null,
          externalId: metadata.externalId ?? null,
          externalIdentifier: metadata.externalIdentifier ?? null,
          externalUrl: metadata.externalUrl ?? null,
          providerMetadata: metadata.providerMetadata ?? {},
          updatedAt: now,
        })
        .where(
          and(
            eq(alertDelivery.id, id),
            eq(alertDelivery.status, 'claimed'),
            eq(alertDelivery.claimedAt, expectedClaimedAt)
          )
        )
        .returning()
      if (!delivered) return false

      const isLinear =
        delivered.channelType === 'linear' ||
        (delivered.channelType === 'destination' &&
          delivered.providerMetadata?.resolvedType === 'linear')
      const isPagerDuty =
        delivered.channelType === 'destination' &&
        delivered.providerMetadata?.resolvedType === 'pagerduty'
      if ((isLinear && delivered.externalId) || isPagerDuty) {
        await tx
          .update(alertEvent)
          .set({
            linearResolutionSyncPending: true,
            // A collector that ran before this delivery cannot acknowledge
            // work that now includes a new external issue reference.
            linearResolutionSyncClaimToken: null,
            linearResolutionSyncClaimedAt: null,
            linearResolutionRetryAt: now,
            linearResolutionAttempts: 0,
            linearResolutionFailedAt: null,
            linearResolutionLastError: null,
            updatedAt: now,
          })
          .where(and(eq(alertEvent.id, delivered.alertEventId), eq(alertEvent.status, 'resolved')))
      }
      // It may have been the last one on its way, after another channel had failed.
      if (event.isCarrier) await releaseAnnouncedWith(tx, event.id)
      return true
    })
  },

  async markFailed(
    id: string,
    options: {
      error: string
      retryable: boolean
      nextRetryAt?: Date | null
      expectedClaimedAt: Date
      /** Replaces the stored metadata, e.g. to label which destination failed. */
      providerMetadata?: Record<string, unknown>
    }
  ): Promise<boolean> {
    const db = await getDb()
    return db.transaction(async (tx) => {
      const event = await lockForDelivery(tx, id)
      if (!event) return false
      const now = new Date()
      const [failed] = await tx
        .update(alertDelivery)
        .set({
          status: 'failed',
          attemptCount: sql`${alertDelivery.attemptCount} + 1`,
          claimedAt: null,
          nextRetryAt: options.retryable ? (options.nextRetryAt ?? now) : null,
          lastError: options.error.slice(0, 1000),
          ...(options.providerMetadata ? { providerMetadata: options.providerMetadata } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(alertDelivery.id, id),
            eq(alertDelivery.status, 'claimed'),
            eq(alertDelivery.claimedAt, options.expectedClaimedAt)
          )
        )
        .returning({ id: alertDelivery.id })
      if (!failed) return false
      if (event.isCarrier) await releaseAnnouncedWith(tx, event.id)
      return true
    })
  },

  async countByStatuses(
    alertEventId: string
  ): Promise<Record<AlertDeliveryStatus | 'leftOut', number>> {
    const db = await getDb()
    // Pages left out on purpose are neither sent nor waiting.
    const status = sql<
      AlertDeliveryStatus | 'leftOut'
    >`CASE WHEN ${alertDelivery.providerMetadata}->>'pagerDutyState' = 'left_out' THEN 'leftOut' ELSE ${alertDelivery.status} END`
    const rows = await db
      .select({
        status,
        count: sql<number>`count(*)`,
      })
      .from(alertDelivery)
      .where(eq(alertDelivery.alertEventId, alertEventId))
      .groupBy(sql`1`)

    return {
      pending: 0,
      claimed: 0,
      delivered: 0,
      failed: 0,
      leftOut: 0,
      ...Object.fromEntries(rows.map((row) => [row.status, toNumber(row.count)])),
    }
  },
}
