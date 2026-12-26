import { and, asc, eq, inArray, or, type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import {
  type AlertDeliveryChannelType,
  type AlertDeliveryStatus,
  alertDelivery,
} from '../db/schemas/alert-delivery/schema'
import type { AlertDelivery } from '../db/schemas/alert-delivery/types'
import { alertEvent } from '../db/schemas/alert-event/schema'
import { type BackgroundFence, ownsBackgroundWorkSql } from './background-lease'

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
 * retried hears of the incidents from their own messages, so the carrier speaks for itself again.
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
  const waiting = deliveries.length - arrived.length - lost.length
  if (deliveries.length > 0) {
    if (arrived.length === deliveries.length) return
    if (carrier.status === 'firing' && lost.length === 0) return
  }

  if (waiting > 0 && carrier.status === 'firing') {
    await tx
      .update(alertEvent)
      .set({
        summary: sql`split_part(${alertEvent.summary}, ${ALSO_FIRED_FOR}, 1)`,
        context: sql`${alertEvent.context} - 'alsoFiredFor' - 'alsoFiredQueues'`,
        updatedAt: new Date(),
      })
      .where(eq(alertEvent.id, carrierId))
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
  await tx
    .insert(alertDelivery)
    .values(
      covered.flatMap((alertEventId) =>
        arrived.map(({ organizationId, channelType, target, providerMetadata }) => ({
          alertEventId,
          organizationId,
          channelType,
          target,
          status: 'delivered' as const,
          // Only what names the channel. The issue, thread or link belongs to the carrier: resolving
          // this incident must not touch it. Secrets have no business here either.
          providerMetadata: {
            ...Object.fromEntries(
              ['type', 'destinationId', 'destinationName', 'resolvedType'].flatMap((key) =>
                providerMetadata?.[key] === undefined ? [] : [[key, providerMetadata[key]]]
              )
            ),
            announcedWith: carrierId,
          },
        }))
      )
    )
    .onConflictDoNothing()
}

export interface AlertDeliveryInput {
  alertEventId: string
  organizationId: string
  channelType: AlertDeliveryChannelType
  target: string
  providerMetadata?: Record<string, unknown>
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
      if (isLinear && delivered.externalId) {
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

  async countByStatuses(alertEventId: string): Promise<Record<AlertDeliveryStatus, number>> {
    const db = await getDb()
    const rows = await db
      .select({
        status: alertDelivery.status,
        count: sql<number>`count(*)`,
      })
      .from(alertDelivery)
      .where(eq(alertDelivery.alertEventId, alertEventId))
      .groupBy(alertDelivery.status)

    return {
      pending: 0,
      claimed: 0,
      delivered: 0,
      failed: 0,
      ...Object.fromEntries(rows.map((row) => [row.status, toNumber(row.count)])),
    }
  },
}
