import { clampHistoryRange } from '@durabull/billing'
import { queueHistorySource } from '@durabull/dal'
import { z } from 'zod'
import { getVisibleHistoryDays } from '../billing/entitlements'
import { getQueueHistory } from './queue-history'
import { getRedisHealthRetentionDays } from './redis-health-history'

export const queueHistoryQuerySchema = z.object({
  windowMinutes: z.coerce.number().int().min(60).max(43_200).default(1_440),
  targetPoints: z.coerce.number().int().min(30).max(1_000).default(300),
  /** Adds the same period one or two weeks earlier, if the plan's history reaches that far. */
  compare: z.enum(['true', 'false']).default('false'),
})

/** Applies the plan's history window, which is the one for Redis health history. */
export async function readQueueHistory(options: {
  organizationId: string
  connectionId: string
  connectionUrl: string
  connectionPrefix: string
  queueName?: string
  query: z.infer<typeof queueHistoryQuerySchema>
}) {
  const { query } = options
  const now = new Date()
  const visibleDays = await getVisibleHistoryDays(options.organizationId)
  const retentionDays = getRedisHealthRetentionDays()
  const range = clampHistoryRange(
    { from: new Date(now.getTime() - query.windowMinutes * 60_000), to: now },
    visibleDays,
    now
  )
  const history = await getQueueHistory({
    connectionId: options.connectionId,
    source: queueHistorySource(options.connectionUrl, options.connectionPrefix),
    queueName: options.queueName,
    from: range.from,
    to: now,
    requestedMinutes: query.windowMinutes,
    targetPoints: query.targetPoints,
    compare: query.compare === 'true',
    visibleDays,
    retentionDays,
  })
  return {
    ...history,
    planHistoryDays: visibleDays,
    retentionDays: visibleDays === null ? retentionDays : Math.min(visibleDays, retentionDays),
    rangeClamped: range.clamped,
  }
}
