import { randomUUID } from 'node:crypto'
import {
  type AlertDelivery,
  type AlertEvent,
  type AlertRule,
  alertCheckCursorRepository,
  alertDeliveryRepository,
  alertEventRepository,
  alertRuleRepository,
  billingRepository,
  connectionOutageRepository,
  linearIssueResolutionRepository,
  pendingWorkRepository,
  type QuietObservation,
  type RedisConnection,
  redisConnectionRepository,
  redisDiscoveredQueueRepository,
  shouldUseEnvConnections,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { isDemoAccountId } from '@durabull/utils/demo-account'
import type { Queue } from 'bullmq'
import { isBillingEnabled } from '../billing/config'
import { countIncident, mayAddIncident, servedDemoConnectionIds } from '../demo/registry'
import { AnnouncementLimit } from './alert-announcements'
import {
  type AlertEvaluation,
  type CursorState,
  evaluateRedisHealthRule,
  evaluateRule,
  planHistory,
  type QueueSnapshot,
} from './alert-evaluator'
import {
  advanceHistory,
  historySource,
  lastScanAt,
  restoreHistory,
  serializeHistory,
} from './alert-history'
import {
  deliveryKey,
  dispatchAlertNotification,
  type NotificationChannel,
  processAlertDeliveries,
} from './alert-notifier'
import {
  confirmWithEvents,
  createScanBudget,
  describeRefusal,
  readQueueSnapshot,
} from './alert-queue-sample'
import { isRuleApplicableToQueue, REFUSALS_CURSOR_SCOPE, RefusalLog } from './alert-refusals'
import {
  finalizePendingAlertRuleDeletion,
  syncLinearIssuesForResolvedEvents,
} from './alert-resolution'
import { createWorkerNames, readQueueSignals } from './alert-signal-sample'
import { compactSignals, planAnnouncement, restoreQueueSignals } from './alert-signals'
import { backgroundFence, mayContinueBackgroundWork, trackBackgroundTask } from './background-tasks'
import { type RedisConnectionOptions, toRedisConnectionOptions } from './connection-options'
import { isSuspendedAsUnreachable } from './connection-outage-state'
import {
  escalateOutages,
  noteReached,
  noteUnreachable,
  recordObservations,
} from './connection-outages'
import { isPageMissing, PagerDutyJobPages } from './pagerduty/pages'
import {
  isQueueHistoryDue,
  isQueueHistoryEnabled,
  type QueueHistoryProbe,
  sampleQueueHistory,
} from './queue-history-sampler'
import { getQueue, getRedis, RedisUnavailableError } from './redis'
import {
  buildRedisHealthSnapshot,
  REDIS_HEALTH_CURSOR_SCOPE,
  REDIS_HEALTH_EVENT_SCOPE,
  restoreRedisHealthSnapshot,
} from './redis-health'
import {
  getRedisHealthRetentionDays,
  getRedisHealthSampleIntervalMs,
  isRedisHealthHistoryEnabled,
  recordRedisHealthSnapshot,
} from './redis-health-history'
import { forgetOldScans, settleFailedJob, withoutSettledJobs } from './settled-failed-jobs'
import { syncSlackAlertMessages } from './slack/alerts'
import { storableText } from './storable-text'

const DEFAULT_DELIVERY_SWEEP_INTERVAL_MS = 15_000
const MAX_STARTUP_JITTER_MS = 30_000
const CONNECTION_TIMEOUT_MS = 30_000
const REDIS_INFO_TIMEOUT_MS = 20_000
const MAX_CONCURRENT_CONNECTIONS = 3
const MAX_FAILURES_IN_A_ROW = 10
const MAX_CONCURRENT_QUEUES = 5
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const EVENT_RETENTION_DAYS = 90
const PENDING_LINEAR_SYNC_MAX_RETENTION_DAYS = 365
const EVENT_CLEANUP_BATCH_SIZE = 5_000
const EVENT_CLEANUP_MAX_BATCHES = 20
const LINEAR_IDEMPOTENCY_RETENTION_DAYS = 365
const DEFAULT_JOB_FAILED_MAX_ISSUES_PER_POLL = 100
const HARD_CAP_JOB_FAILED_MAX_ISSUES_PER_POLL = 500
/** Its visitor may add many such rules at once (docs/adr/0004). */
const MAX_ISSUES_PER_POLL_OF_DEMO = 25
const DELIVERY_SWEEP_LIMIT = 10
const MAX_CONCURRENT_DELIVERY_SWEEPS = 10
const DELIVERY_SWEEP_BUDGET_MS = 20_000
const DEFAULT_JOB_AUTO_RESOLVE_INTERVAL_MS = 5 * 60_000
const JOB_AUTO_RESOLVE_BATCH_LIMIT = 500

let pollTimer: ReturnType<typeof setInterval> | null = null
let deliverySweepTimer: ReturnType<typeof setInterval> | null = null
let resolutionRecoveryTimer: ReturnType<typeof setInterval> | null = null
let cleanupTimer: ReturnType<typeof setInterval> | null = null
let jobAutoResolveTimer: ReturnType<typeof setInterval> | null = null
let startupTimer: ReturnType<typeof setTimeout> | null = null
let isRunning = false
let pollInProgress = false
let demoPollInProgress = false
let deliverySweepInProgress = false
let resolutionRecoveryInProgress = false
let slackSyncInProgress = false
let jobAutoResolveInProgress = false
// Timeouts bound a cycle's wait, but Redis/DB promises may remain alive. Keep
// those connections registered until their work actually settles so later
// cycles cannot start another worker against the same cursor.
const inFlightConnectionPolls = new Map<string, Promise<void>>()

async function runConnectionPollOnce(
  connectionId: string,
  worker: () => Promise<void>,
  timeoutMs = CONNECTION_TIMEOUT_MS
): Promise<void> {
  if (inFlightConnectionPolls.has(connectionId)) return
  const processing = trackBackgroundTask(worker).finally(() => {
    if (inFlightConnectionPolls.get(connectionId) === processing) {
      inFlightConnectionPolls.delete(connectionId)
    }
  })
  inFlightConnectionPolls.set(connectionId, processing)
  try {
    await withTimeout(processing, timeoutMs, `Connection ${connectionId}`)
  } catch (error) {
    // One unavailable customer must not stop other connections in this cycle.
    console.error(`[alert-monitor] Connection ${connectionId} poll failed:`, error)
  }
}

interface MonitorCursorRow {
  lastMetricsSnapshot: unknown
  lastCheckedAt: Date
  lastObservationToken: string
  lastFailedCount: number
  lastCompletedCount: number
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function isPendingEvaluation(cursor: MonitorCursorRow | undefined): boolean {
  return objectValue(cursor?.lastMetricsSnapshot)?.evaluationApplied === false
}

function restoreEvaluationBaseline(value: unknown): CursorState | null {
  const baseline = objectValue(objectValue(value)?.evaluationBaseline)
  if (!baseline) return null
  const lastCheckedAt =
    typeof baseline.lastCheckedAt === 'string' ? new Date(baseline.lastCheckedAt) : null
  if (
    !lastCheckedAt ||
    !Number.isFinite(lastCheckedAt.getTime()) ||
    typeof baseline.lastFailedCount !== 'number' ||
    typeof baseline.lastCompletedCount !== 'number'
  ) {
    return null
  }
  return {
    lastCheckedAt,
    lastFailedCount: baseline.lastFailedCount,
    lastCompletedCount: baseline.lastCompletedCount,
  }
}

function restoreQueueSnapshot(value: unknown): QueueSnapshot | null {
  const source = objectValue(value)
  const jobCounts = objectValue(source?.jobCounts)
  const failedMetrics = objectValue(source?.failedMetrics)
  const completedMetrics = objectValue(source?.completedMetrics)
  if (
    source?.kind !== 'queue' ||
    typeof source.queueName !== 'string' ||
    typeof source.connectionName !== 'string' ||
    !jobCounts ||
    !failedMetrics ||
    !completedMetrics ||
    !['failed', 'waiting', 'active', 'completed'].every(
      (key) => typeof jobCounts[key] === 'number'
    ) ||
    typeof failedMetrics.count !== 'number' ||
    !Array.isArray(failedMetrics.dataPoints) ||
    typeof completedMetrics.count !== 'number' ||
    !Array.isArray(completedMetrics.dataPoints)
  ) {
    return null
  }

  return {
    queueName: source.queueName,
    connectionName: source.connectionName,
    jobCounts: jobCounts as QueueSnapshot['jobCounts'],
    failedMetrics: failedMetrics as unknown as QueueSnapshot['failedMetrics'],
    completedMetrics: completedMetrics as unknown as QueueSnapshot['completedMetrics'],
    history: restoreHistory(source.history) ?? undefined,
    signals: restoreQueueSignals(source.signals),
  }
}

function capturedRuleRevisions(rules: AlertRule[]): Array<{ id: string; updatedAt: string }> {
  return rules.map((rule) => ({ id: rule.id, updatedAt: rule.updatedAt.toISOString() }))
}

/**
 * Pending observations are replayed only for the exact rule revisions that
 * existed when the sample was collected. This prevents a new or edited rule
 * from firing against data that predates that rule revision after a restart.
 * Legacy pending snapshots intentionally match no rules and are safely
 * superseded by the fresh sample collected immediately after replay.
 */
function wasRuleRevisionCaptured(rule: AlertRule, value: unknown): boolean {
  const revisions = objectValue(value)?.applicableRuleRevisions
  if (!Array.isArray(revisions)) return false
  return revisions.some((value) => {
    const revision = objectValue(value)
    return revision?.id === rule.id && revision.updatedAt === rule.updatedAt.toISOString()
  })
}

function getPollIntervalMs(): number {
  return getRedisHealthSampleIntervalMs()
}

function getDeliverySweepIntervalMs(): number {
  return Math.max(5_000, Math.min(getPollIntervalMs(), DEFAULT_DELIVERY_SWEEP_INTERVAL_MS))
}

function getJobAutoResolveIntervalMs(): number {
  return Math.max(
    30_000,
    env.DURABULL_ALERT_JOB_RESOLVE_INTERVAL_MS ?? DEFAULT_JOB_AUTO_RESOLVE_INTERVAL_MS
  )
}

function isAlertMonitorEnabled(): boolean {
  return env.DURABULL_ALERT_ENABLED !== false
}

function getUniqueQueueNames(rules: AlertRule[], discoveredQueueNames: string[]): string[] {
  const queueNames = new Set<string>()
  let needsAllDiscovered = false

  for (const rule of rules) {
    if (typeof rule.queueName === 'string' && rule.queueName.trim().length > 0) {
      queueNames.add(rule.queueName)
    }

    const filterList = Array.isArray(rule.filterQueueNames) ? rule.filterQueueNames : []

    if (rule.queueFilterMode === 'include' && filterList.length > 0) {
      for (const name of filterList) queueNames.add(name)
    } else if (rule.queueName === null) {
      needsAllDiscovered = true
    }
  }

  if (needsAllDiscovered) {
    for (const queueName of discoveredQueueNames) {
      queueNames.add(queueName)
    }
  }

  return Array.from(queueNames)
}

const QUEUE_IS_GONE: AlertEvaluation = {
  triggered: false,
  available: true,
  summary: '',
  context: {},
}

/**
 * BullMQ keeps the `meta` key as long as the queue is there, also when it is empty. Ask before
 * `getQueue`, which writes that key and so brings a deleted queue back.
 */
async function queueExists(connection: RedisConnection, queueName: string): Promise<boolean> {
  const redis = await getRedis(
    connection.id,
    connection.url,
    undefined,
    alertRedisOptions(connection)
  )
  try {
    return (await redis.exists(`${connection.prefix}:${queueName}:meta`)) > 0
  } catch (error) {
    // Not allowed to ask, so go on as if it were there.
    if (describeRefusal(error)) return true
    throw error
  }
}

async function loadDiscoveredQueueNames(connectionId: string): Promise<string[]> {
  const names: string[] = []
  const pageSize = 500
  let offset = 0

  while (true) {
    const rows = await redisDiscoveredQueueRepository.listByConnection(connectionId, {
      offset,
      limit: pageSize,
    })
    if (rows.length === 0) break
    names.push(...rows.map((row) => row.name))
    if (rows.length < pageSize) break
    offset += rows.length
  }

  return names
}

/** The Redis client reports an unreachable Redis itself, once instead of with every check. */
function logMonitorError(message: string, error: unknown): void {
  if (!(error instanceof RedisUnavailableError)) console.error(message, error)
}

class TimeoutError extends Error {}

function alertRedisOptions(connection: RedisConnection): RedisConnectionOptions {
  return { ...toRedisConnectionOptions(connection.allowSelfSignedCerts), background: true }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null

  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function startAlertMonitor(): void {
  if (isRunning) return
  const alertsEnabled = isAlertMonitorEnabled()
  const redisHealthHistoryEnabled = isRedisHealthHistoryEnabled()
  const queueHistoryEnabled = isQueueHistoryEnabled()

  isRunning = true
  const pollIntervalMs = getPollIntervalMs()
  const deliverySweepIntervalMs = getDeliverySweepIntervalMs()
  const jitter = Math.floor(Math.random() * MAX_STARTUP_JITTER_MS)
  console.log(
    `[alert-monitor] Starting in ${(jitter / 1000).toFixed(0)}s, poll interval ${Math.round(pollIntervalMs / 1000)}s, alerts ${alertsEnabled ? 'enabled' : 'disabled'}, Redis health history ${redisHealthHistoryEnabled ? `enabled (${getRedisHealthRetentionDays()}d retention)` : 'disabled'}, queue history ${queueHistoryEnabled ? 'enabled' : 'disabled'}`
  )

  startupTimer = setTimeout(() => {
    void trackBackgroundTask(runCleanup)
    cleanupTimer = setInterval(() => void trackBackgroundTask(runCleanup), CLEANUP_INTERVAL_MS)
    if (alertsEnabled || redisHealthHistoryEnabled || queueHistoryEnabled) {
      void trackBackgroundTask(runPollCycle)
      pollTimer = setInterval(() => void trackBackgroundTask(runPollCycle), pollIntervalMs)
    }
    // Manual resolutions and rule deletions still need external cleanup when
    // automatic alert evaluation is disabled.
    resolutionRecoveryTimer = setInterval(
      () => void trackBackgroundTask(runResolutionRecoveryIfNeeded),
      deliverySweepIntervalMs
    )
    if (alertsEnabled) {
      void trackBackgroundTask(runDeliverySweepCycle)
      void trackBackgroundTask(runJobAutoResolveCycle)
      deliverySweepTimer = setInterval(
        () => void trackBackgroundTask(runDeliverySweepCycle),
        deliverySweepIntervalMs
      )
      jobAutoResolveTimer = setInterval(
        () => void trackBackgroundTask(runJobAutoResolveCycle),
        getJobAutoResolveIntervalMs()
      )
    }
  }, jitter)
}

export function stopAlertMonitor(): void {
  if (startupTimer) {
    clearTimeout(startupTimer)
    startupTimer = null
  }
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (deliverySweepTimer) {
    clearInterval(deliverySweepTimer)
    deliverySweepTimer = null
  }
  if (resolutionRecoveryTimer) {
    clearInterval(resolutionRecoveryTimer)
    resolutionRecoveryTimer = null
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer)
    cleanupTimer = null
  }
  if (jobAutoResolveTimer) {
    clearInterval(jobAutoResolveTimer)
    jobAutoResolveTimer = null
  }
  if (isRunning) console.log('[alert-monitor] Stopped.')
  isRunning = false
}

/** What gets no background work: paused by the plan, or its Redis was gone for too long. */
async function loadSuspensions(): Promise<{
  connections: Set<string>
  rules: Set<string>
}> {
  const billing = isBillingEnabled()
  const [unreachable, connections, rules] = await Promise.all([
    connectionOutageRepository.findSuspendedIds(),
    billing ? billingRepository.allSuspendedIds('connection') : [],
    billing ? billingRepository.allSuspendedIds('alert_rule') : [],
  ])
  return { connections: new Set([...unreachable, ...connections]), rules: new Set(rules) }
}

type ConnectionRules = [connectionId: string, rules: AlertRule[]]

async function runPollCycle(): Promise<void> {
  if (pollInProgress) return
  pollInProgress = true
  let ofDemoAccounts: ConnectionRules[] = []

  try {
    // Skips disabled rules and rules snoozed via mutedUntil; snoozed rules
    // resume automatically on the first poll after the timestamp passes.
    const evaluateAlerts = isAlertMonitorEnabled()
    const collectRedisHealth = isRedisHealthHistoryEnabled()
    const collectQueueHistory = isQueueHistoryEnabled()
    const filterEnvConnections = evaluateAlerts && shouldUseEnvConnections()
    const [rules, allConnections, suspended] = await Promise.all([
      evaluateAlerts ? alertRuleRepository.findAllActive() : Promise.resolve([]),
      collectRedisHealth || collectQueueHistory || filterEnvConnections
        ? redisConnectionRepository.findAllIdsUnsafe()
        : Promise.resolve([]),
      loadSuspensions(),
    ])
    // The store of a demo account is only reachable from the process that serves the visit, and
    // during a deployment there is another one. The query above leaves all of them out.
    const demoConnections = new Set(servedDemoConnectionIds())
    // Suspended connections and rules stop polling and evaluation; their
    // configuration is preserved and nothing in the customer's Redis changes.
    const connections = [...allConnections, ...demoConnections].filter(
      (id) => !suspended.connections.has(id)
    )
    const activeConnectionIds = new Set(connections)
    const rulesByConnection = new Map<string, AlertRule[]>()
    for (const rule of rules) {
      if (suspended.rules.has(rule.id) || suspended.connections.has(rule.connectionId)) continue
      if (isDemoAccountId(rule.organizationId) && !demoConnections.has(rule.connectionId)) continue
      // Env-managed connections can leave historical rows and rules behind
      // when configuration changes. Never dial a connection that is no longer
      // part of the active configuration.
      if (filterEnvConnections && !activeConnectionIds.has(rule.connectionId)) continue
      const existing = rulesByConnection.get(rule.connectionId) ?? []
      existing.push(rule)
      rulesByConnection.set(rule.connectionId, existing)
    }
    if (collectRedisHealth || collectQueueHistory) {
      for (const connectionId of connections) {
        if (!collectRedisHealth && !isQueueHistoryDue(connectionId)) continue
        if (!rulesByConnection.has(connectionId)) rulesByConnection.set(connectionId, [])
      }
    }

    const entries = Array.from(rulesByConnection.entries())
    ofDemoAccounts = entries.filter(([id]) => demoConnections.has(id))
    await pollConnections(
      entries.filter(([id]) => !demoConnections.has(id)),
      MAX_CONCURRENT_CONNECTIONS
    )
    // Not awaited, so that a slow email provider never delays the next poll.
    if (await recordObservations()) void trackBackgroundTask(escalateOutages)
  } catch (error) {
    console.error('[alert-monitor] Poll cycle failed:', error)
  } finally {
    pollInProgress = false
  }
  await pollDemoAccounts(ofDemoAccounts)
}

/** After the customers and apart from them, so that no visitor can delay an alert of theirs. */
async function pollDemoAccounts(entries: ConnectionRules[]): Promise<void> {
  if (demoPollInProgress) return
  demoPollInProgress = true
  try {
    await pollConnections(entries, 1)
  } catch (error) {
    console.error('[alert-monitor] Poll cycle of the demo accounts failed:', error)
  } finally {
    demoPollInProgress = false
  }
}

async function pollConnections(entries: ConnectionRules[], concurrency: number): Promise<void> {
  const collectRedisHealth = isRedisHealthHistoryEnabled()
  await processWithConcurrency(entries, concurrency, async ([connectionId, connectionRules]) => {
    if (!mayContinueBackgroundWork()) return
    await runConnectionPollOnce(connectionId, async () => {
      const queueHistory: QueueHistoryProbe | undefined = isQueueHistoryDue(connectionId)
        ? {}
        : undefined
      await processConnection(connectionId, connectionRules, {
        collectRedisHealth,
        queueHistory,
      })
      if (queueHistory) await sampleQueueHistory(queueHistory)
    })
  })
}

async function runDeliverySweepCycle(): Promise<void> {
  if (deliverySweepInProgress) return
  deliverySweepInProgress = true
  try {
    if (await pendingWorkRepository.hasAlertDeliveries()) await processDueAlertDeliveries()
  } catch (error) {
    console.error('[alert-monitor] Delivery sweep cycle failed:', error)
  } finally {
    deliverySweepInProgress = false
  }
}

async function processDueAlertDeliveries(): Promise<void> {
  const startedAt = Date.now()

  while (mayContinueBackgroundWork() && Date.now() - startedAt < DELIVERY_SWEEP_BUDGET_MS) {
    const deliveries = await alertDeliveryRepository.claimDue(
      DELIVERY_SWEEP_LIMIT,
      backgroundFence()
    )
    if (deliveries.length === 0) return

    await processWithConcurrency(
      deliveries,
      MAX_CONCURRENT_DELIVERY_SWEEPS,
      processDueAlertDelivery
    )
    if (deliveries.length < DELIVERY_SWEEP_LIMIT) return
  }
}

/**
 * Mirrors acknowledgements and resolutions made anywhere (web, MCP,
 * auto-resolve, rule changes) into the Slack messages for those incidents.
 * It has its own in-progress guard and is never awaited by the recovery
 * cycle, so a slow Slack never delays Linear sync or rule deletion (nor
 * makes the cycle skip its next run), and a Linear outage never holds Slack back.
 */
function startSlackMessageSync(): void {
  if (slackSyncInProgress) return
  slackSyncInProgress = true
  void trackBackgroundTask(() => syncSlackAlertMessages({ limit: 25 }))
    .catch((error) => {
      console.error('[alert-monitor] Slack message sync failed:', error)
    })
    .finally(() => {
      slackSyncInProgress = false
    })
}

/** The hourly cleanup runs the whole cycle without asking. */
async function runResolutionRecoveryIfNeeded(): Promise<void> {
  try {
    if (await pendingWorkRepository.hasIncidentCleanup()) await runResolutionRecoveryCycle()
  } catch (error) {
    console.error('[alert-monitor] Resolution recovery check failed:', error)
  }
}

async function runResolutionRecoveryCycle(): Promise<void> {
  if (resolutionRecoveryInProgress || !mayContinueBackgroundWork()) return
  resolutionRecoveryInProgress = true
  startSlackMessageSync()
  try {
    const pendingSync = await alertEventRepository.findPendingLinearResolutionSync(10)
    if (pendingSync.length > 0) {
      await syncLinearIssuesForResolvedEvents(pendingSync)
    }

    const deletionClaimToken = randomUUID()
    const deletionRules = await alertRuleRepository.claimDeletionRequested(3, deletionClaimToken)
    await processWithConcurrency(deletionRules, 3, async (rule) => {
      await finalizePendingAlertRuleDeletion(rule, deletionClaimToken)
    })
  } catch (error) {
    console.error('[alert-monitor] Resolution recovery cycle failed:', error)
  } finally {
    resolutionRecoveryInProgress = false
  }
}

async function processDueAlertDelivery(delivery: AlertDelivery): Promise<void> {
  try {
    const event = await alertEventRepository.findById(
      delivery.alertEventId,
      delivery.organizationId
    )
    if (!event) {
      await markDeliveryFailedWithoutRetry(delivery, 'Alert event no longer exists.')
      return
    }

    const rule = await alertRuleRepository.findById(event.alertRuleId, event.organizationId)
    if (!rule) {
      await markDeliveryFailedWithoutRetry(delivery, 'Alert rule no longer exists.')
      return
    }

    const connection = await redisConnectionRepository.findByIdUnsafe(event.connectionId)
    if (!connection) {
      await markDeliveryFailedWithoutRetry(delivery, 'Redis connection no longer exists.')
      return
    }

    await processAlertDeliveries(event, connection, rule.name, {
      claimedDeliveries: [delivery],
      background: true,
    })
    // Once it counts as sent, no poll looks at it again, so a page that got lost would stay lost.
    if (!(await isPageMissing(rule, event))) await markLegacyNotificationSentIfComplete(event.id)
  } catch (error) {
    console.error('[alert-monitor] Due delivery sweep failed:', {
      deliveryId: delivery.id,
      alertEventId: delivery.alertEventId,
      error,
    })
    await markDeliveryFailedForRetry(
      delivery,
      error instanceof Error ? error.message : 'Due delivery sweep failed.'
    )
  }
}

async function markDeliveryFailedWithoutRetry(
  delivery: AlertDelivery,
  error: string
): Promise<void> {
  if (!(delivery.claimedAt instanceof Date)) {
    console.error(
      '[alert-monitor] Claimed delivery is missing claimedAt; cannot mark non-retryable.',
      {
        deliveryId: delivery.id,
      }
    )
    return
  }
  await alertDeliveryRepository.markFailed(delivery.id, {
    error,
    retryable: false,
    expectedClaimedAt: delivery.claimedAt,
  })
}

async function markDeliveryFailedForRetry(delivery: AlertDelivery, error: string): Promise<void> {
  if (!(delivery.claimedAt instanceof Date)) {
    console.error('[alert-monitor] Claimed delivery is missing claimedAt; cannot mark retryable.', {
      deliveryId: delivery.id,
    })
    return
  }
  await alertDeliveryRepository.markFailed(delivery.id, {
    error,
    retryable: true,
    nextRetryAt: new Date(Date.now() + 30_000),
    expectedClaimedAt: delivery.claimedAt,
  })
}

async function processConnection(
  connectionId: string,
  rules: AlertRule[],
  options: { collectRedisHealth?: boolean; queueHistory?: QueueHistoryProbe } = {}
): Promise<void> {
  try {
    // findByIdUnsafe bypasses org-scoping because this internal worker monitors
    // connections across organizations. IDs originate only from persisted rules
    // or the repository's internal active-connection enumeration, never user input.
    const connection = await redisConnectionRepository.findByIdUnsafe(connectionId)
    // Disabled and suspended connections get no background polling or alert evaluation.
    if (!connection?.enabled || isSuspendedAsUnreachable(connection)) return
    if (options.queueHistory) options.queueHistory.connection = connection

    const cursors = await alertCheckCursorRepository.findByConnection(connectionId)
    const cursorMap = new Map(cursors.map((cursor) => [cursor.queueName, cursor]))
    const redisHealthRules = rules.filter((rule) => rule.type === 'redis_health')
    const queueRules = rules.filter((rule) => rule.type !== 'redis_health')
    const isJobRule = (rule: AlertRule) => rule.type === 'job_failed'
    const [activeScopes, jobEventFingerprints] = await Promise.all([
      alertEventRepository.findActiveFiringScopes(
        new Map(
          rules
            .filter((rule) => !isJobRule(rule))
            .map((rule) => [
              rule.id,
              ((rule.notificationChannels ?? []) as NotificationChannel[]).map(deliveryKey),
            ])
        )
      ),
      alertEventRepository.findJobEventFingerprints(rules.filter(isJobRule).map((rule) => rule.id)),
    ])

    if (redisHealthRules.length > 0 || options.collectRedisHealth === true) {
      await processRedisHealthRules(connection, redisHealthRules, cursorMap, {
        persistHistory: options.collectRedisHealth === true,
        // The queues below keep one client open anyway; a second connection would only cost.
        shareClient: queueRules.length > 0,
        activeScopes,
        queueHistory: options.queueHistory,
      })
    }

    if (queueRules.length === 0) return

    const discoveredQueueNames = await loadDiscoveredQueueNames(connectionId)
    const queueNames = getUniqueQueueNames(queueRules, discoveredQueueNames)
    // Rules for all queues lose sight of a queue that is deleted. Its incidents must still end.
    const watched = new Set(queueNames)
    const undiscovered = new Set<string>()
    const rulesById = new Map(queueRules.map((rule) => [rule.id, rule]))
    for (const scope of activeScopes.keys()) {
      const separator = scope.indexOf(':')
      const rule = rulesById.get(scope.slice(0, separator))
      const queueName = scope.slice(separator + 1)
      if (rule && !watched.has(queueName) && isRuleApplicableToQueue(rule, queueName)) {
        undiscovered.add(queueName)
      }
    }
    queueNames.push(...undiscovered)
    if (queueNames.length === 0) return

    const source = historySource(connection)
    for (const [queueName, row] of cursorMap) {
      const stored = restoreHistory(objectValue(row.lastMetricsSnapshot)?.history)
      // Written before the connection was changed, or by a poll that was still under way then.
      if (stored?.source && stored.source !== source) cursorMap.delete(queueName)
    }
    // Reading events is limited per poll, so those who have waited longest for it go first.
    const scannedAt = (queueName: string) =>
      lastScanAt(objectValue(cursorMap.get(queueName)?.lastMetricsSnapshot)?.history)
    queueNames.sort((a, b) => scannedAt(a) - scannedAt(b))

    const scheduleRuleIds = queueRules
      .filter((rule) => rule.type === 'schedule_missed')
      .map((rule) => rule.id)
    const lastAnnouncements =
      activeScopes.size > 0
        ? await alertEventRepository.findActiveAnnouncements(scheduleRuleIds)
        : new Map<string, unknown>()

    const quietObservations: QuietObservation[] = []
    const pagerDutyPages = new PagerDutyJobPages()
    const scanBudget = createScanBudget()
    const workerNames = createWorkerNames()
    const announcements = new AnnouncementLimit()
    const refusals = new RefusalLog()
    const processQueue = async (queueName: string) => {
      if (!mayContinueBackgroundWork()) return
      refusals.start(queueName)
      if (undiscovered.has(queueName) && !(await queueExists(connection, queueName))) {
        for (const rule of queueRules) {
          if (!activeScopes.has(`${rule.id}:${queueName}`)) continue
          await processAlertEvaluation(rule, queueName, QUEUE_IS_GONE, connection)
        }
        refusals.clear(queueName)
        return
      }

      const queue = await getQueue(
        connectionId,
        connection.url,
        queueName,
        connection.prefix,
        alertRedisOptions(connection)
      )

      let cursorRow = cursorMap.get(queueName) as MonitorCursorRow | undefined
      let cursor: CursorState | null = cursorRow
        ? isPendingEvaluation(cursorRow)
          ? restoreEvaluationBaseline(cursorRow.lastMetricsSnapshot)
          : {
              lastCheckedAt: cursorRow.lastCheckedAt,
              lastFailedCount: cursorRow.lastFailedCount,
              lastCompletedCount: cursorRow.lastCompletedCount,
            }
        : null

      if (cursorRow && isPendingEvaluation(cursorRow)) {
        const pendingCursor = cursorRow
        const pendingSnapshot = restoreQueueSnapshot(cursorRow.lastMetricsSnapshot)
        if (pendingSnapshot) {
          const pendingRules = queueRules.filter(
            (rule) =>
              rule.type !== 'job_failed' &&
              isRuleApplicableToQueue(rule, queueName) &&
              wasRuleRevisionCaptured(rule, pendingCursor.lastMetricsSnapshot)
          )
          for (const rule of pendingRules) {
            await evaluateAndMaybeAlert(
              rule,
              pendingSnapshot,
              cursor,
              connection,
              cursorRow.lastCheckedAt,
              queueName,
              cursorRow.lastObservationToken,
              activeScopes,
              announcements
            )
          }
        }

        const pending = objectValue(cursorRow.lastMetricsSnapshot) ?? {}
        const replayedCursor = await alertCheckCursorRepository.upsert({
          connectionId,
          queueName,
          lastCheckedAt: cursorRow.lastCheckedAt,
          observationToken: cursorRow.lastObservationToken,
          lastFailedCount: pendingSnapshot?.jobCounts.failed ?? cursorRow.lastFailedCount,
          lastCompletedCount: pendingSnapshot?.jobCounts.completed ?? cursorRow.lastCompletedCount,
          lastMetricsSnapshot: { ...pending, evaluationApplied: true },
        })
        if (
          replayedCursor.lastCheckedAt.getTime() !== cursorRow.lastCheckedAt.getTime() ||
          replayedCursor.lastObservationToken !== cursorRow.lastObservationToken
        ) {
          return
        }
        cursorRow = replayedCursor
        cursor = {
          lastCheckedAt: replayedCursor.lastCheckedAt,
          lastFailedCount: replayedCursor.lastFailedCount,
          lastCompletedCount: replayedCursor.lastCompletedCount,
        }
      }

      const observationToken = randomUUID()
      const applicableRules = queueRules.filter((rule) => isRuleApplicableToQueue(rule, queueName))
      const replayableRules = applicableRules.filter((rule) => rule.type !== 'job_failed')
      const plan = planHistory(replayableRules)
      const previous = restoreHistory(objectValue(cursorRow?.lastMetricsSnapshot)?.history)
      let sampled = await readQueueSnapshot(queue, queueName, connection.name, {
        plan,
        newestFailure: previous?.newestFailure ?? null,
      }).catch((error) => {
        const reason = describeRefusal(error)
        if (reason) {
          noteReached(connectionId)
          refusals.add({ queueName, reason, isTotal: true })
        }
        throw error
      })
      noteReached(connectionId)
      if (plan.signals) {
        const open = replayableRules.flatMap(
          (rule) => lastAnnouncements.get(`${rule.id}:${queueName}`) ?? []
        )
        const read = await readQueueSignals(queue, plan.signals, workerNames, {
          follow: open.flatMap(followedSchedules),
          followsAll: open.length > 0 && open.every(followsAllSchedules),
          stopped: open.flatMap(stoppedSchedules),
        })
        if (read.signalsError?.isRefused) {
          refusals.add({ queueName, reason: read.signalsError.reason, isTotal: false })
        }
        sampled = { ...sampled, ...read }
      }
      if (!sampled.signalsError) refusals.clear(queueName)
      // Counter deltas must use the time the values were actually observed,
      // not the start of a potentially slow Redis round trip.
      const capturedAt = new Date()

      let snapshot = sampled
      if (replayableRules.length > 0) {
        const history = advanceHistory({
          previous,
          cursor,
          snapshot: sampled,
          capturedAt,
          plan,
          pollIntervalMs: getPollIntervalMs(),
          source,
        })
        snapshot = await confirmWithEvents(
          queue,
          { ...sampled, history },
          replayableRules,
          capturedAt,
          plan,
          scanBudget
        )
      }
      const storedHistory = snapshot.history && serializeHistory(snapshot.history)

      for (const rule of replayableRules) {
        const scope = `${rule.id}:${queueName}`
        if (!lastAnnouncements.has(scope)) continue
        const evaluation = evaluateRule(rule, snapshot, cursor, capturedAt)
        // Another schedule missed its run, so the open incident is not the whole story any more.
        if (hasNews(rule, evaluation, lastAnnouncements.get(scope))) activeScopes.set(scope, false)
      }
      const isQuiet = replayableRules.every((rule) =>
        isUneventful(
          rule,
          queueName,
          evaluateRule(rule, snapshot, cursor, capturedAt),
          activeScopes
        )
      )
      if (isQuiet) {
        quietObservations.push({
          queueName,
          lastCheckedAt: capturedAt,
          observationToken,
          lastFailedCount: snapshot.jobCounts.failed,
          lastCompletedCount: snapshot.jobCounts.completed,
          history: storedHistory,
        })
      } else {
        const evaluationBaseline = cursor
          ? {
              lastCheckedAt: cursor.lastCheckedAt.toISOString(),
              lastFailedCount: cursor.lastFailedCount,
              lastCompletedCount: cursor.lastCompletedCount,
            }
          : null
        const pendingSnapshot = {
          kind: 'queue',
          queueName,
          connectionName: connection.name,
          capturedAt: capturedAt.toISOString(),
          jobCounts: snapshot.jobCounts,
          failedMetrics: snapshot.failedMetrics,
          completedMetrics: snapshot.completedMetrics,
          history: storedHistory,
          signals: snapshot.signals && compactSignals(snapshot.signals),
          evaluationApplied: false,
          evaluationBaseline,
          applicableRuleRevisions: capturedRuleRevisions(replayableRules),
        }

        const appliedCursor = await alertCheckCursorRepository.upsert({
          connectionId,
          queueName,
          lastCheckedAt: capturedAt,
          observationToken,
          lastFailedCount: snapshot.jobCounts.failed,
          lastCompletedCount: snapshot.jobCounts.completed,
          lastMetricsSnapshot: pendingSnapshot,
        })
        if (
          appliedCursor.lastCheckedAt.getTime() !== capturedAt.getTime() ||
          appliedCursor.lastObservationToken !== observationToken
        ) {
          return
        }

        for (const rule of replayableRules) {
          await evaluateAndMaybeAlert(
            rule,
            snapshot,
            cursor,
            connection,
            capturedAt,
            queueName,
            observationToken,
            activeScopes,
            announcements
          )
        }

        await alertCheckCursorRepository.patchSnapshot(
          { connectionId, queueName, lastCheckedAt: capturedAt, observationToken },
          { evaluationApplied: true }
        )
      }

      // Last, so that a problem here cannot hold up the other rules.
      for (const rule of applicableRules.filter(isJobRule)) {
        const fingerprint = jobEventFingerprints.get(`${rule.id}:${queueName}`) ?? ''
        await scanFailedJobsAndMaybeAlert(
          rule,
          queue,
          connection,
          queueName,
          fingerprint,
          pagerDutyPages
        )
      }
    }

    try {
      await processWithConcurrency(
        queueNames,
        // One at a time leaves the connections to the database to customers.
        isDemoAccountId(connection.organizationId) ? 1 : MAX_CONCURRENT_QUEUES,
        processQueue
      )
    } finally {
      await alertCheckCursorRepository.recordQuiet(connectionId, quietObservations)
      await finishPagerDutyPages(pagerDutyPages, connection)
      await refusals.store(
        connectionId,
        queueNames,
        cursorMap.get(REFUSALS_CURSOR_SCOPE)?.lastMetricsSnapshot
      )
      if (mayContinueBackgroundWork()) {
        await announcements.sendSummaries(connection, markLegacyNotificationSentIfComplete)
      }
    }
  } catch (error) {
    noteUnreachable(connectionId, error)
    logMonitorError(`[alert-monitor] Connection ${connectionId} failed:`, error)
  }
}

async function processRedisHealthRules(
  connection: RedisConnection,
  rules: AlertRule[],
  cursorMap: Map<string, MonitorCursorRow>,
  options: {
    persistHistory?: boolean
    shareClient?: boolean
    activeScopes?: Map<string, boolean>
    queueHistory?: QueueHistoryProbe
  } = {}
): Promise<void> {
  try {
    let cursor = cursorMap.get(REDIS_HEALTH_CURSOR_SCOPE)
    if (cursor && isPendingEvaluation(cursor)) {
      const pendingCursor = cursor
      const pendingSnapshot = restoreRedisHealthSnapshot(cursor.lastMetricsSnapshot)
      const source = objectValue(cursor.lastMetricsSnapshot) ?? {}
      let historyPersisted = pendingSnapshot?.historyPersisted === true
      if (pendingSnapshot && options.persistHistory === true && !historyPersisted) {
        try {
          await recordRedisHealthSnapshot(connection.id, pendingSnapshot)
          historyPersisted = true
        } catch (error) {
          console.error(
            `[alert-monitor] Redis health history replay failed for ${connection.id}:`,
            error
          )
        }
      }
      if (pendingSnapshot) {
        for (const rule of rules.filter((candidate) =>
          wasRuleRevisionCaptured(candidate, pendingCursor.lastMetricsSnapshot)
        )) {
          await processAlertEvaluation(
            rule,
            REDIS_HEALTH_EVENT_SCOPE,
            evaluateRedisHealthRule(rule, pendingSnapshot),
            connection,
            cursor.lastCheckedAt,
            REDIS_HEALTH_CURSOR_SCOPE,
            cursor.lastObservationToken,
            options.activeScopes
          )
        }
      }
      const replayedCursor = await alertCheckCursorRepository.upsert({
        connectionId: connection.id,
        queueName: REDIS_HEALTH_CURSOR_SCOPE,
        lastCheckedAt: cursor.lastCheckedAt,
        observationToken: cursor.lastObservationToken,
        lastFailedCount: 0,
        lastCompletedCount: 0,
        lastMetricsSnapshot: {
          ...source,
          historyPersisted,
          evaluationApplied: true,
        },
      })
      if (
        replayedCursor.lastCheckedAt.getTime() !== cursor.lastCheckedAt.getTime() ||
        replayedCursor.lastObservationToken !== cursor.lastObservationToken
      ) {
        return
      }
      cursor = replayedCursor
    }

    const previous = restoreRedisHealthSnapshot(cursor?.lastMetricsSnapshot)
    const redis = await getRedis(
      connection.id,
      connection.url,
      connection.name,
      alertRedisOptions(connection),
      { cache: options.shareClient === true }
    ).catch((error) => {
      if (options.queueHistory) options.queueHistory.unreachable = true
      noteUnreachable(connection.id, error)
      throw error
    })
    // A new client had to be answered to get here. The shared one may have lost its Redis since.
    if (!options.shareClient) noteReached(connection.id)
    const observationToken = randomUUID()
    if (options.queueHistory) {
      options.queueHistory.redis = redis
      options.queueHistory.shared = options.shareClient === true
    }
    let info: string
    try {
      info = await withTimeout(
        redis.info(),
        REDIS_INFO_TIMEOUT_MS,
        `Redis INFO for ${connection.id}`
      )
      noteReached(connection.id)
    } catch (error) {
      // Any other answer, such as a forbidden INFO, still leaves queues to be sampled.
      if (options.queueHistory && error instanceof TimeoutError) {
        options.queueHistory.unreachable = true
      }
      if (error instanceof Error && error.name === 'ReplyError') noteReached(connection.id)
      throw error
    } finally {
      // History collection is enabled by default for every connection. A
      // caller-owned probe prevents that from retaining one socket forever
      // per tenant connection and bounds live probes by monitor concurrency.
      // A due queue history sample still needs it and closes it afterwards.
      if (!options.shareClient && !options.queueHistory) redis.disconnect?.(false)
    }
    // INFO counters represent the completed response. Timestamping here keeps
    // CPU/eviction/rejection rates accurate even when Redis responds slowly.
    const capturedAt = new Date()
    const snapshot = buildRedisHealthSnapshot(info, connection.name, capturedAt, previous)

    const evaluationBaseline = previous ?? null
    const pendingSnapshot = {
      ...snapshot,
      historyPersisted: false,
      evaluationApplied: false,
      evaluationBaseline,
      applicableRuleRevisions: capturedRuleRevisions(rules),
    }
    const initialCursor = await alertCheckCursorRepository.upsert({
      connectionId: connection.id,
      queueName: REDIS_HEALTH_CURSOR_SCOPE,
      lastCheckedAt: capturedAt,
      observationToken,
      lastFailedCount: 0,
      lastCompletedCount: 0,
      lastMetricsSnapshot: pendingSnapshot,
    })

    let historyPersisted = false
    if (options.persistHistory === true) {
      try {
        await recordRedisHealthSnapshot(connection.id, snapshot)
        historyPersisted = true
      } catch (error) {
        // History persistence must not prevent active rules from evaluating.
        console.error(
          `[alert-monitor] Redis health history write failed for ${connection.id}:`,
          error
        )
      }
    }

    const observation = {
      connectionId: connection.id,
      queueName: REDIS_HEALTH_CURSOR_SCOPE,
      lastCheckedAt: capturedAt,
      observationToken,
    }
    const superseded =
      historyPersisted && rules.length > 0
        ? !(await alertCheckCursorRepository.patchSnapshot(observation, { historyPersisted }))
        : initialCursor.lastCheckedAt.getTime() !== capturedAt.getTime() ||
          initialCursor.lastObservationToken !== observationToken
    if (superseded) return

    for (const rule of rules) {
      await processAlertEvaluation(
        rule,
        REDIS_HEALTH_EVENT_SCOPE,
        evaluateRedisHealthRule(rule, snapshot),
        connection,
        capturedAt,
        REDIS_HEALTH_CURSOR_SCOPE,
        observationToken,
        options.activeScopes
      )
    }

    await alertCheckCursorRepository.patchSnapshot(observation, {
      historyPersisted,
      evaluationApplied: true,
    })
  } catch (error) {
    logMonitorError(`[alert-monitor] Redis INFO health check failed for ${connection.id}:`, error)
  }
}

async function evaluateAndMaybeAlert(
  rule: AlertRule,
  snapshot: QueueSnapshot,
  cursor: CursorState | null,
  connection: RedisConnection,
  capturedAt?: Date,
  cursorScope?: string,
  observationToken?: string,
  activeScopes?: Map<string, boolean>,
  announcements?: AnnouncementLimit
): Promise<void> {
  const evaluation = evaluateRule(rule, snapshot, cursor, capturedAt)

  await processAlertEvaluation(
    rule,
    snapshot.queueName,
    evaluation,
    connection,
    capturedAt,
    cursorScope,
    observationToken,
    activeScopes,
    announcements
  )
}

/**
 * Nothing changes: no incident is open or due, or it is open and its messages are on their way.
 * This is the usual case, which needs no queries.
 */
function isUneventful(
  rule: AlertRule,
  eventScope: string,
  evaluation: AlertEvaluation,
  activeScopes: Map<string, boolean>
): boolean {
  if (evaluation.available === false) return true
  const announced = activeScopes.get(`${rule.id}:${eventScope}`)
  return evaluation.triggered ? announced === true : announced === undefined
}

async function processAlertEvaluation(
  rule: AlertRule,
  eventScope: string,
  evaluation: AlertEvaluation,
  connection: RedisConnection,
  capturedAt?: Date,
  cursorScope?: string,
  observationToken?: string,
  /** Open incidents of this poll's rules, see `findActiveFiringScopes`. */
  activeScopes?: Map<string, boolean>,
  announcements?: AnnouncementLimit
): Promise<void> {
  if (activeScopes) {
    if (isUneventful(rule, eventScope, evaluation, activeScopes)) return
    if (evaluation.triggered) activeScopes.set(`${rule.id}:${eventScope}`, false)
  }

  const currentRule = await alertRuleRepository.findById(rule.id, rule.organizationId)
  if (
    !currentRule ||
    !currentRule.enabled ||
    (currentRule.mutedUntil !== null && currentRule.mutedUntil.getTime() > Date.now()) ||
    !matchesRuleEvaluationState(currentRule, rule)
  ) {
    return
  }

  // An absent INFO field or missing rate baseline is unknown, not healthy.
  // Preserve an open incident until a later sample can actually evaluate it.
  if (evaluation.available === false) return

  const latestEvaluation =
    capturedAt && cursorScope && observationToken
      ? { connectionId: rule.connectionId, queueName: cursorScope, capturedAt, observationToken }
      : undefined

  if (!evaluation.triggered) {
    const activeEvent = await alertEventRepository.findActiveFiring(rule.id, eventScope)
    if (activeEvent) {
      await alertEventRepository.resolveActiveIfRuleCurrent(
        activeEvent.id,
        rule.organizationId,
        rule,
        latestEvaluation,
        evaluation === QUEUE_IS_GONE ? 'queue_not_found' : undefined
      )
      // Resolution atomically enqueues external cleanup. The bounded recovery
      // worker owns network I/O so polling cannot stall on provider outages.
    }
    return
  }

  const activeEvent = await alertEventRepository.findActiveFiring(rule.id, eventScope)
  if (activeEvent && hasNews(rule, evaluation, announcementOf(activeEvent))) {
    // If the process stops before the new incident is stored, the repeated evaluation creates it.
    const { event } = await alertEventRepository.resolveActiveIfRuleCurrent(
      activeEvent.id,
      rule.organizationId,
      rule,
      latestEvaluation,
      'replaced'
    )
    if (!event) return
  } else if (activeEvent) {
    await announceOpenIncident(activeEvent, rule, connection, announcements)
    return
  }

  // Cooldown anchors to the most recent non-suppressed event; anchoring to
  // suppressed events would extend the window on every suppression.
  const recentEvent = await alertEventRepository.findMostRecentFiredForRule(rule.id, eventScope)
  const recentMetric = redisHealthMetricFromContext(recentEvent?.context)
  const evaluatedMetric = redisHealthMetricFromContext(evaluation.context)
  const plan =
    evaluation.missed &&
    planAnnouncement(
      evaluation.missed,
      announcementOf(recentEvent),
      Date.now(),
      rule.cooldownMinutes * 60_000
    )
  const cooldownApplies =
    !plan?.isNews &&
    !wasInvalidatedByRuleChange(recentEvent?.context) &&
    (rule.type !== 'redis_health' ||
      (recentMetric !== null && evaluatedMetric !== null && recentMetric === evaluatedMetric))
  if (recentEvent && cooldownApplies) {
    const cooldownMs = rule.cooldownMinutes * 60_000
    const elapsedMs = Date.now() - recentEvent.firedAt.getTime()
    if (elapsedMs < cooldownMs) {
      // Record the suppression so it is visible in the incident history.
      // Coalesced to one event per cooldown window; never dispatches.
      await alertEventRepository.upsertSuppressed(
        {
          alertRuleId: rule.id,
          organizationId: rule.organizationId,
          connectionId: rule.connectionId,
          queueName: eventScope,
          type: rule.type,
          summary: evaluation.summary,
          context: (evaluation.context ?? {}) as Record<string, unknown>,
          dedupeKey: `suppressed:${recentEvent.id}`,
          observationToken,
        },
        {
          expectedRule: rule,
          latestEvaluation,
        }
      )
      console.log(`[alert-monitor] Suppressed alert for rule "${rule.name}" on ${eventScope}`)
      return
    }
  }

  if (!mayAddIncident(rule)) return
  const { event, created, staleRule } = await alertEventRepository.createOrGetActive(
    {
      alertRuleId: rule.id,
      organizationId: rule.organizationId,
      connectionId: rule.connectionId,
      queueName: eventScope,
      type: rule.type,
      summary: evaluation.summary,
      context: plan
        ? { ...evaluation.context, announcement: plan.announcement }
        : evaluation.context,
      firedAt: new Date(),
    },
    {
      expectedRule: rule,
      latestEvaluation,
    }
  )

  if (staleRule || !event) return

  if (created) {
    countIncident(rule.connectionId)
    console.log(`[alert-monitor] Alert fired: ${evaluation.summary}`)
  }
  if (!created) {
    await announceOpenIncident(event, rule, connection, announcements)
    return
  }
  if (announcements && !announcements.admit(rule, event)) return

  const channels = (rule.notificationChannels ?? []) as NotificationChannel[]
  if (channels.length === 0) return

  try {
    await dispatchAlertNotification(event, channels, connection, rule.name, { background: true })
    await markLegacyNotificationSentIfComplete(event.id)
  } catch (error) {
    console.error('[alert-monitor] Notification dispatch failed:', error)
  }
}

const announcementOf = (event: Pick<AlertEvent, 'context'> | null): unknown =>
  objectValue(event?.context)?.announcement

function followedSchedules(announcement: unknown): string[] {
  const follow = objectValue(announcement)?.follow
  return Array.isArray(follow) ? follow.filter((id) => typeof id === 'string') : []
}

function stoppedSchedules(announcement: unknown): string[] {
  const stopped = objectValue(announcement)?.stopped
  return Array.isArray(stopped) ? stopped.filter((entry) => typeof entry === 'string') : []
}

const followsAllSchedules = (announcement: unknown): boolean =>
  followedSchedules(announcement).length > 0 && objectValue(announcement)?.followsSome !== true

function hasNews(rule: AlertRule, evaluation: AlertEvaluation, last: unknown): boolean {
  return (
    evaluation.missed !== undefined &&
    planAnnouncement(evaluation.missed, last, Date.now(), rule.cooldownMinutes * 60_000).isNews
  )
}

/** Sends what is missing for an incident that an earlier evaluation opened. */
async function announceOpenIncident(
  event: AlertEvent,
  rule: AlertRule,
  connection: RedisConnection,
  announcements?: AnnouncementLimit
): Promise<void> {
  // Announced everywhere; the delivery sweep takes care of manual retries.
  if (event.notificationSentAt) return
  try {
    if (announcements) {
      const deliveries = await alertDeliveryRepository.listByEvent(event.id)
      const existing = new Set(deliveries.map((item) => `${item.channelType}:${item.target}`))
      const channels = (rule.notificationChannels ?? []) as NotificationChannel[]
      const complete = channels.every((channel) => existing.has(deliveryKey(channel)))
      if (!complete && !announcements.admit(rule, event, deliveries.length > 0)) return
    }
    await resumeAlertNotification(event, rule, connection)
    await markLegacyNotificationSentIfComplete(event.id)
  } catch (error) {
    console.error('[alert-monitor] Delivery retry failed:', error)
  }
}

async function resumeAlertNotification(
  event: AlertEvent,
  rule: AlertRule,
  connection: RedisConnection
): Promise<void> {
  const channels = (rule.notificationChannels ?? []) as NotificationChannel[]
  if (event.status === 'firing' && !event.notificationSentAt && channels.length > 0) {
    // A crash can occur after event creation but before enqueueing deliveries.
    // Enqueue is idempotent, so replay also repairs this gap without resending
    // deliveries that have already completed.
    await dispatchAlertNotification(event, channels, connection, rule.name, { background: true })
  } else {
    await processAlertDeliveries(event, connection, rule.name, { background: true })
  }
}

function matchesRuleEvaluationState(current: AlertRule, expected: AlertRule): boolean {
  return (
    current.updatedAt.getTime() === expected.updatedAt.getTime() &&
    current.type === expected.type &&
    current.queueName === expected.queueName &&
    current.queueFilterMode === expected.queueFilterMode &&
    current.cooldownMinutes === expected.cooldownMinutes &&
    JSON.stringify(current.config) === JSON.stringify(expected.config) &&
    JSON.stringify(current.filterQueueNames) === JSON.stringify(expected.filterQueueNames) &&
    JSON.stringify(current.notificationChannels) === JSON.stringify(expected.notificationChannels)
  )
}

function redisHealthMetricFromContext(context: unknown): string | null {
  if (!context || typeof context !== 'object') return null
  const metric = (context as Record<string, unknown>).metric
  return typeof metric === 'string' && metric.length > 0 ? metric : null
}

function wasInvalidatedByRuleChange(context: unknown): boolean {
  return (
    typeof context === 'object' &&
    context !== null &&
    (context as Record<string, unknown>).ruleRevisionInvalidated === true
  )
}

async function scanFailedJobsAndMaybeAlert(
  rule: AlertRule,
  queue: Pick<Queue, 'getRanges'> & { getJob: (jobId: string) => Promise<unknown> },
  connection: RedisConnection,
  queueName: string,
  /** See `findJobEventFingerprints`. Without it, every known job is checked again. */
  fingerprint?: string,
  /** Shared by the queues of one poll. The caller finishes it. */
  sharedPages?: PagerDutyJobPages
): Promise<void> {
  const pagerDutyPages = sharedPages ?? new PagerDutyJobPages()
  const config = (rule.config ?? {}) as Record<string, unknown>
  const requestedMax =
    typeof config.maxIssuesPerPoll === 'number'
      ? Math.floor(config.maxIssuesPerPoll)
      : DEFAULT_JOB_FAILED_MAX_ISSUES_PER_POLL
  const maxIssuesPerPoll = Math.min(
    isDemoAccountId(rule.organizationId)
      ? MAX_ISSUES_PER_POLL_OF_DEMO
      : HARD_CAP_JOB_FAILED_MAX_ISSUES_PER_POLL,
    Math.max(1, requestedMax)
  )

  const toDedupeKey = (jobId: string) => `job:${connection.id}:${queueName}:${storableText(jobId)}`
  const jobIds = await queue.getRanges(['failed'], 0, maxIssuesPerPoll - 1, false)
  const openJobIds = await withoutSettledJobs(rule, queueName, jobIds, {
    toDedupeKey,
    fingerprint,
  })
  // Every job up to the limit is news, so there may be more behind it.
  const mayHaveMore =
    jobIds.length === maxIssuesPerPoll && openJobIds.includes(jobIds[jobIds.length - 1] ?? '')
  // Loading a job transfers all of its data, so only do it for jobs that need an alert.
  const jobs = await Promise.all(openJobIds.map((jobId) => queue.getJob(jobId)))
  for (const rawJob of jobs) {
    const job = normalizeFailedJob(rawJob)
    if (!job.id) continue
    if (!mayAddIncident(rule)) return

    const dedupeKey = toDedupeKey(job.id)
    const result = await alertEventRepository.createOrGetByDedupeKey(
      {
        alertRuleId: rule.id,
        organizationId: rule.organizationId,
        connectionId: rule.connectionId,
        queueName,
        type: rule.type,
        status: 'firing',
        summary: `Job ${job.id} failed in ${queueName}${job.failedReason ? `: ${job.failedReason}` : ''}`,
        context: {
          jobId: job.id,
          jobName: job.name,
          failedReason: job.failedReason,
          attemptsMade: job.attemptsMade,
          attempts: job.attempts,
          failedAt: job.failedAt,
        },
        firedAt: job.failedAt ? new Date(job.failedAt) : new Date(),
        dedupeKey,
      },
      { expectedRule: rule }
    )
    // A rule may be disabled, edited, or deleted while the Redis scan runs.
    // The repository checks its revision under the same lock as event creation.
    if (!result) return
    const { event, created } = result
    if (created) countIncident(rule.connectionId)
    const jobId = job.id
    const settle = async () => {
      await markLegacyNotificationSentIfComplete(event.id)
      settleFailedJob(rule, queueName, jobId, event.id)
    }
    const allChannels = (rule.notificationChannels ?? []) as NotificationChannel[]
    const pageOnCall = async () =>
      event.status === 'firing' &&
      !event.notificationSentAt &&
      (await pagerDutyPages.add(rule, event, {
        isNew: created,
        mayHaveMore: mayHaveMore && String(jobId) === String(jobIds[jobIds.length - 1]),
        onQueued: settle,
      }))

    if (!created) {
      // A left-out page keeps an alert from counting as sent, but there is nothing to resume.
      if (await isDoneExceptLeftOutPages(event.id)) {
        settleFailedJob(rule, queueName, jobId, event.id)
        continue
      }
      const isHeld = await pageOnCall()
      const channels = await pagerDutyPages.otherChannels(rule, allChannels)
      await resumeAlertNotification(event, { ...rule, notificationChannels: channels }, connection)
      if (!isHeld) await settle()
      continue
    }

    console.log(`[alert-monitor] Job failed alert fired: ${event.summary}`)

    if (allChannels.length === 0) continue

    try {
      const isHeld = await pageOnCall()
      const channels = await pagerDutyPages.otherChannels(rule, allChannels)
      await dispatchAlertNotification(event, channels, connection, rule.name, { background: true })
      if (!isHeld) await settle()
    } catch (error) {
      console.error('[alert-monitor] Job failed notification dispatch failed:', error)
    }
  }
  if (!sharedPages) await finishPagerDutyPages(pagerDutyPages, connection)
}

/** On an error, the jobs are not settled and the next poll sees them again. */
async function finishPagerDutyPages(
  pages: PagerDutyJobPages,
  connection: RedisConnection
): Promise<void> {
  try {
    for (const event of await pages.finish()) {
      const rule = await alertRuleRepository.findById(event.alertRuleId, event.organizationId)
      if (!rule) continue
      await processAlertDeliveries(event, connection, rule.name, { background: true })
      await markLegacyNotificationSentIfComplete(event.id)
    }
  } catch (error) {
    console.error('[alert-monitor] PagerDuty summary failed:', error)
  }
}

async function isDoneExceptLeftOutPages(eventId: string): Promise<boolean> {
  const counts = await alertDeliveryRepository.countByStatuses(eventId)
  return counts.leftOut > 0 && counts.pending + counts.claimed + counts.failed === 0
}

function normalizeFailedJob(rawJob: unknown): {
  id: string | null
  name: string | null
  failedReason: string | null
  attemptsMade: number | null
  attempts: number | null
  failedAt: string | null
} {
  const source =
    typeof rawJob === 'object' && rawJob !== null ? (rawJob as Record<string, unknown>) : {}
  const opts =
    typeof source.opts === 'object' && source.opts !== null
      ? (source.opts as Record<string, unknown>)
      : {}
  const failedAtMs =
    typeof source.finishedOn === 'number'
      ? source.finishedOn
      : typeof source.processedOn === 'number'
        ? source.processedOn
        : null

  return {
    id:
      typeof source.id === 'string' || typeof source.id === 'number'
        ? storableText(String(source.id))
        : null,
    name: typeof source.name === 'string' ? storableText(source.name) : null,
    failedReason:
      typeof source.failedReason === 'string' ? storableText(source.failedReason, 500) : null,
    attemptsMade: typeof source.attemptsMade === 'number' ? source.attemptsMade : null,
    attempts: typeof opts.attempts === 'number' ? opts.attempts : null,
    failedAt: failedAtMs ? new Date(failedAtMs).toISOString() : null,
  }
}

async function markLegacyNotificationSentIfComplete(eventId: string): Promise<void> {
  const counts = await alertDeliveryRepository.countByStatuses(eventId)
  const total = counts.pending + counts.claimed + counts.delivered + counts.failed
  // An alert that reached nobody because its page was left out has not been sent.
  if (total === 0 ? counts.leftOut === 0 : counts.delivered === total) {
    await alertEventRepository.markNotificationSent(eventId)
  }
}

async function runJobAutoResolveCycle(): Promise<void> {
  if (jobAutoResolveInProgress) return
  jobAutoResolveInProgress = true

  try {
    // Suspended connections are never dialed, here or in the poll cycle.
    // They are left out of the query itself, so their events cannot take
    // every slot of the batch.
    const suspended = await loadSuspensions()
    const events = await alertEventRepository.findFiringJobEvents({
      limit: JOB_AUTO_RESOLVE_BATCH_LIMIT,
      excludeConnectionIds: [...suspended.connections],
    })
    if (events.length === 0) return

    const eventsByConnection = new Map<string, AlertEvent[]>()
    for (const event of events) {
      const existing = eventsByConnection.get(event.connectionId) ?? []
      existing.push(event)
      eventsByConnection.set(event.connectionId, existing)
    }

    const resolvedEvents: AlertEvent[] = []
    await processWithConcurrency(
      Array.from(eventsByConnection.entries()),
      MAX_CONCURRENT_CONNECTIONS,
      async ([connectionId, connectionEvents]) => {
        try {
          const resolved = await withTimeout(
            autoResolveCompletedJobEvents(connectionId, connectionEvents),
            CONNECTION_TIMEOUT_MS,
            `Job auto-resolve for connection ${connectionId}`
          )
          resolvedEvents.push(...resolved)
        } catch (error) {
          logMonitorError(`[alert-monitor] Job auto-resolve failed for ${connectionId}:`, error)
        }
      }
    )

    if (resolvedEvents.length > 0) {
      console.log(
        `[alert-monitor] Auto-resolved ${resolvedEvents.length} alert(s) whose jobs completed`
      )
    }
  } catch (error) {
    console.error('[alert-monitor] Job auto-resolve cycle failed:', error)
  } finally {
    jobAutoResolveInProgress = false
  }
}

async function autoResolveCompletedJobEvents(
  connectionId: string,
  events: AlertEvent[]
): Promise<AlertEvent[]> {
  const connection = await redisConnectionRepository.findByIdUnsafe(connectionId)
  if (!connection?.enabled || isSuspendedAsUnreachable(connection)) return []

  const resolved: AlertEvent[] = []
  const existing = new Map<string, boolean>()
  for (const event of events) {
    if (!mayContinueBackgroundWork()) break
    const jobId = getEventJobId(event.context)
    if (!jobId) continue

    const exists = existing.get(event.queueName) ?? (await queueExists(connection, event.queueName))
    existing.set(event.queueName, exists)
    if (!exists) continue

    const queue = await getQueue(
      connectionId,
      connection.url,
      event.queueName,
      connection.prefix,
      alertRedisOptions(connection)
    )

    const state = await queue.getJobState(jobId)
    if (state !== 'completed') continue

    const resolvedEvent = await alertEventRepository.resolve(
      event.id,
      event.organizationId,
      'auto_job_completed'
    )
    if (resolvedEvent) resolved.push(resolvedEvent)
  }

  return resolved
}

function getEventJobId(context: unknown): string | null {
  const source =
    typeof context === 'object' && context !== null ? (context as Record<string, unknown>) : {}
  return typeof source.jobId === 'string' && source.jobId.length > 0 ? source.jobId : null
}

/**
 * PagerDuty work that a release without PagerDuty support finished without doing it. Such a
 * release only ran before this process or while it took over, so two looks are enough.
 */
let pagerDutyRecoveriesLeft = 2

async function recoverPagerDutyWork(): Promise<void> {
  if (pagerDutyRecoveriesLeft <= 0) return
  pagerDutyRecoveriesLeft -= 1
  try {
    await alertDeliveryRepository.rearmPagerDutyResolutions()
    if (!isAlertMonitorEnabled()) return
    // The delivery sweep sends what is queued here.
    const pages = new PagerDutyJobPages()
    for (const {
      delivery,
      event,
    } of await alertDeliveryRepository.findRefusedPagerDutyDeliveries()) {
      if (event.type !== 'job_failed') {
        await alertDeliveryRepository.resetForRetry(delivery.id, event.id)
        continue
      }
      const rule = await alertRuleRepository.findById(event.alertRuleId, event.organizationId)
      if (rule) await pages.add(rule, event, { isNew: true })
    }
    await pages.finish()
  } catch (error) {
    console.error('[alert-monitor] PagerDuty recovery failed:', error)
  }
}

async function runCleanup(): Promise<void> {
  forgetOldScans()
  await recoverPagerDutyWork()
  await runResolutionRecoveryCycle()

  try {
    const cutoff = new Date(Date.now() - LINEAR_IDEMPOTENCY_RETENTION_DAYS * 24 * 60 * 60 * 1000)
    let deleted = 0
    for (let batch = 0; batch < EVENT_CLEANUP_MAX_BATCHES; batch += 1) {
      const batchDeleted = await linearIssueResolutionRepository.deleteCompletedOlderThan(
        cutoff,
        EVENT_CLEANUP_BATCH_SIZE
      )
      deleted += batchDeleted
      if (batchDeleted < EVENT_CLEANUP_BATCH_SIZE) break
    }
    if (deleted > 0) {
      console.log(`[alert-monitor] Cleaned up ${deleted} Linear idempotency records`)
    }
  } catch (error) {
    console.error('[alert-monitor] Linear idempotency cleanup failed:', error)
  }

  try {
    let deletedTotal = 0
    for (let batch = 0; batch < EVENT_CLEANUP_MAX_BATCHES; batch += 1) {
      const deleted = await alertEventRepository.deleteOlderThan(
        EVENT_RETENTION_DAYS,
        PENDING_LINEAR_SYNC_MAX_RETENTION_DAYS,
        EVENT_CLEANUP_BATCH_SIZE
      )
      deletedTotal += deleted
      if (deleted < EVENT_CLEANUP_BATCH_SIZE) break
    }
    if (deletedTotal > 0) {
      console.log(`[alert-monitor] Cleaned up ${deletedTotal} old alert events`)
    }
    if (deletedTotal === EVENT_CLEANUP_BATCH_SIZE * EVENT_CLEANUP_MAX_BATCHES) {
      console.warn('[alert-monitor] Alert event cleanup reached its per-run safety limit.')
    }
  } catch (error) {
    console.error('[alert-monitor] Alert event cleanup failed:', error)
  }
}

async function processWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return

  const queue = [...items]
  let failure: { reason: unknown } | undefined
  let failuresInARow = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (queue.length > 0) {
      const item = queue.shift()
      if (!item) return
      try {
        await worker(item)
        failuresInARow = 0
      } catch (reason) {
        failure ??= { reason }
        failuresInARow += 1
        // One bad item must not hold up the others. If everything fails, trying the rest is no use.
        if (reason instanceof RedisUnavailableError || failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          queue.length = 0
        }
      }
    }
  })

  // Keep ownership of the cycle until every sibling worker settles, even if
  // one fails; releasing it early can overlap a later cycle with live siblings.
  await Promise.all(workers)
  if (failure) throw failure.reason
}

export const __alertMonitorTestUtils = {
  getUniqueQueueNames,
  isRuleApplicableToQueue,
  evaluateAndMaybeAlert,
  processAlertEvaluation,
  scanFailedJobsAndMaybeAlert,
  createPagerDutyPages: () => new PagerDutyJobPages(),
  finishPagerDutyPages,
  allowPagerDutyRecovery: () => {
    pagerDutyRecoveriesLeft = 2
  },
  normalizeFailedJob,
  processConnection,
  processRedisHealthRules,
  processDueAlertDeliveries,
  processWithConcurrency,
  runPollCycle,
  runConnectionPollOnce,
  runJobAutoResolveCycle,
  autoResolveCompletedJobEvents,
  getEventJobId,
  runCleanup,
}
