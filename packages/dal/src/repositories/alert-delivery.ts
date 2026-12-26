import { and, asc, eq, sql } from 'drizzle-orm'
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

  /**
   * Stores what an attempt is about to do (or did), while the claim is held and the incident is
   * open. False means the attempt must not go ahead.
   */
  async recordAttempt(
    id: string,
    expectedClaimedAt: Date,
    providerMetadata: Record<string, unknown>
  ): Promise<boolean> {
    const db = await getDb()
    const rows = await db
      .update(alertDelivery)
      .set({ providerMetadata, updatedAt: new Date() })
      .where(
        and(
          eq(alertDelivery.id, id),
          eq(alertDelivery.status, 'claimed'),
          eq(alertDelivery.claimedAt, expectedClaimedAt),
          sql`EXISTS (
            SELECT 1 FROM ${alertEvent}
            WHERE ${alertEvent.id} = ${alertDelivery.alertEventId}
              AND ${alertEvent.status} = 'firing'
          )`
        )
      )
      .returning({ id: alertDelivery.id })
    return rows.length > 0
  },

  /** For incident cleanup, which runs after the delivery itself has finished. */
  async updateProviderMetadata(
    id: string,
    providerMetadata: Record<string, unknown>
  ): Promise<void> {
    const db = await getDb()
    await db
      .update(alertDelivery)
      .set({ providerMetadata, updatedAt: new Date() })
      .where(eq(alertDelivery.id, id))
  },

  /**
   * Queues resolved alerts whose PagerDuty incident is still marked open for another cleanup.
   * A release that does not know PagerDuty (the previous one during a deploy, or after a
   * rollback) finishes the cleanup of such alerts without closing the incident.
   */
  async rearmPagerDutyResolutions(
    options: { alertEventId?: string; limit?: number } = {}
  ): Promise<number> {
    const db = await getDb()
    const now = new Date()
    const rows = await db
      .update(alertEvent)
      .set({
        linearResolutionSyncPending: true,
        linearResolutionSyncClaimToken: null,
        linearResolutionSyncClaimedAt: null,
        linearResolutionRetryAt: now,
        linearResolutionAttempts: 0,
        updatedAt: now,
      })
      .where(
        sql`${alertEvent.id} IN (
          SELECT event.id
          FROM ${alertDelivery} AS delivery
          JOIN ${alertEvent} AS event ON event.id = delivery.alert_event_id
          WHERE delivery.channel_type = 'destination'
            AND delivery.provider_metadata->>'pagerDutyState' = 'open'
            AND event.status = 'resolved'
            AND event.linear_resolution_sync_pending = false
            ${options.alertEventId ? sql`AND event.id = ${options.alertEventId}` : sql``}
          LIMIT ${options.limit ?? 500}
        )`
      )
      .returning({ id: alertEvent.id })
    return rows.length
  },

  /**
   * Sends pages that such a release gave up on because it did not know the destination type,
   * as long as their alert is still firing.
   */
  async requeueUnknownPagerDutyDeliveries(limit = 500): Promise<number> {
    const db = await getDb()
    const rows = await db
      .update(alertDelivery)
      .set({ status: 'pending', claimedAt: null, nextRetryAt: null, updatedAt: new Date() })
      .where(
        sql`${alertDelivery.id} IN (
          SELECT delivery.id
          FROM ${alertDelivery} AS delivery
          JOIN ${alertEvent} AS event ON event.id = delivery.alert_event_id
          WHERE delivery.channel_type = 'destination'
            AND delivery.status = 'failed'
            AND delivery.next_retry_at IS NULL
            AND delivery.last_error LIKE '%has an unknown type: pagerduty'
            AND event.status = 'firing'
          LIMIT ${limit}
        )`
      )
      .returning({ id: alertDelivery.id })
    return rows.length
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
      const [delivery] = await tx
        .select({ alertEventId: alertDelivery.alertEventId })
        .from(alertDelivery)
        .where(eq(alertDelivery.id, id))
        .limit(1)
      if (!delivery) return false

      // Serialize with resolution before publishing the issue reference. Lock
      // the event first, matching cascading deletion's parent-to-child order.
      await tx
        .select({ id: alertEvent.id })
        .from(alertEvent)
        .where(eq(alertEvent.id, delivery.alertEventId))
        .for('update')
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
    const now = new Date()
    const rows = await db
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

    return rows.length > 0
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
