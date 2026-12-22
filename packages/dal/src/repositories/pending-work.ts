import { type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { alertDelivery } from '../db/schemas/alert-delivery/schema'
import { alertEvent } from '../db/schemas/alert-event/schema'
import { alertRule } from '../db/schemas/alert-rule/schema'
import { billingWebhookEvent } from '../db/schemas/billing/schema'
import { slackAlertMessage } from '../db/schemas/slack-alert-message/schema'
import { rowsFromExecute } from './alert-delivery'
import { outOfSyncSql } from './slack-alert-message'

async function anyRow(...queries: SQL[]): Promise<boolean> {
  const db = await getDb()
  const result = await db.execute(
    sql`SELECT ${sql.join(
      queries.map((query) => sql`EXISTS (${query})`),
      sql` OR `
    )} AS found`
  )
  // Drivers decide how a boolean arrives. Only a clear no may skip the work.
  return rowsFromExecute<{ found: unknown }>(result)[0]?.found !== false
}

/**
 * Asked every few seconds before the statements that claim work, which are many times larger.
 * Each question covers everything its job could claim and more (such as a retry that is not due
 * yet), so the answer can cause a needless run but never hide work.
 */
export const pendingWorkRepository = {
  hasAlertDeliveries: (): Promise<boolean> =>
    anyRow(
      sql`SELECT 1 FROM ${alertDelivery} WHERE status IN ('pending', 'claimed')`,
      sql`SELECT 1 FROM ${alertDelivery} WHERE status = 'failed' AND next_retry_at IS NOT NULL`
    ),

  /** Linear and Slack updates for changed incidents, and rules waiting to be deleted. */
  hasIncidentCleanup: (): Promise<boolean> =>
    anyRow(
      sql`SELECT 1 FROM ${alertEvent} WHERE status = 'resolved' AND linear_resolution_sync_pending = true`,
      sql`SELECT 1 FROM ${alertRule} WHERE deletion_requested_at IS NOT NULL`,
      sql`SELECT 1 FROM ${slackAlertMessage} AS message
        JOIN ${alertEvent} AS event ON event.id = message.alert_event_id
        WHERE ${outOfSyncSql}`
    ),

  hasBillingEvents: (): Promise<boolean> =>
    anyRow(
      sql`SELECT 1 FROM ${billingWebhookEvent} WHERE status IN ('pending', 'failed', 'processing')`
    ),
}
