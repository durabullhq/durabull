import type { AlertRule } from '@durabull/dal'
import { z } from 'zod'
import {
  advanceHistory,
  countInWindow,
  type HistoryPlan,
  MAX_WINDOW_MINUTES,
  MINUTE_MS,
  type QueueHistory,
} from './alert-history'
import {
  backlogConfigSchema,
  evaluateBacklog,
  evaluateScheduleMissed,
  evaluateWorkersMissing,
  type MissedRuns,
  planSignals,
  type QueueSignals,
  type SignalsError,
  scheduleMissedConfigSchema,
  workersMissingConfigSchema,
} from './alert-signals'
import {
  type RedisHealthConfig,
  type RedisHealthMetric,
  type RedisHealthSnapshot,
  redisHealthConfigSchema,
} from './redis-health'

export interface AlertEvaluation {
  triggered: boolean
  /** False means this sample cannot determine whether the condition is healthy. */
  available?: boolean
  summary: string
  /** Waiting does not make it available: the queue or its workers have to be set up differently. */
  needsSetup?: boolean
  context: Record<string, unknown>
  /** Set by missed schedules, for `planAnnouncement`. Not stored. */
  missed?: MissedRuns
}

export interface QueueSnapshot {
  queueName: string
  connectionName: string
  /** `waiting` is every job a worker could start now, so prioritized and overdue ones too. */
  jobCounts: { failed: number; waiting: number; active: number; completed: number }
  failedMetrics: MetricSeries
  completedMetrics: MetricSeries
  /** When the reading began: a job that finished later may be missing from the numbers above. */
  readAt?: number
  /** The same moment in the clock of Redis, from just before the totals were read there. */
  redisReadAt?: number
  /** Failed jobs newer than any the last poll saw, and when the newest one finished. */
  newFailures?: { count: number; newest: number }
  /** Why the events could not be read, if a rule needed them. */
  eventsError?: string
  /** What earlier polls add to this one. Without it, only the cursor's totals are known. */
  history?: QueueHistory
  /** Only read for the rules in `alert-signals.ts`; null if Redis did not answer. */
  signals?: QueueSignals | null
  signalsError?: SignalsError
}

/** BullMQ's metrics of one kind; all zero and empty unless the workers collect them. */
export interface MetricSeries {
  /** Finished jobs since metrics were turned on. */
  count: number
  /** Finished jobs per minute, newest first, up to the minute before `prevTS`. */
  dataPoints: number[]
  /** When a job last finished in a new minute. The points are not moved on until one does. */
  prevTS?: number
  prevCount?: number
}

export interface CursorState {
  lastFailedCount: number
  lastCompletedCount: number
  lastCheckedAt: Date
}

export interface FailureThresholdConfig {
  count: number
  windowMinutes: number
}

export interface FailureRateConfig {
  rate: number
  windowMinutes: number
  minSample: number
}

export interface QueueStalledConfig {
  stalledMinutes: number
}

const failureThresholdConfigSchema = z.object({
  count: z.number().int().min(1),
  windowMinutes: z.number().int().min(1),
})

const failureRateConfigSchema = z.object({
  rate: z.number().min(0.01).max(1),
  windowMinutes: z.number().int().min(1),
  minSample: z.number().int().min(1),
})

const queueStalledConfigSchema = z.object({
  stalledMinutes: z.number().int().min(1),
})

const MIN_FRAGMENTATION_BYTES = 10 * 1024 * 1024

const REDIS_HEALTH_METRIC_META: Record<
  RedisHealthMetric,
  {
    label: string
    unit: '%' | 'MiB' | 'ratio' | 'clients' | 'keys/min' | 'connections/min'
  }
> = {
  memory_usage_percent: { label: 'Memory usage', unit: '%' },
  used_memory_megabytes: { label: 'Memory allocated', unit: 'MiB' },
  resident_memory_megabytes: { label: 'Resident memory', unit: 'MiB' },
  cpu_usage_percent: { label: 'CPU usage', unit: '%' },
  memory_fragmentation_ratio: { label: 'Memory fragmentation', unit: 'ratio' },
  connected_clients_percent: { label: 'Client capacity', unit: '%' },
  blocked_clients: { label: 'Blocked clients', unit: 'clients' },
  evicted_keys_per_minute: { label: 'Key evictions', unit: 'keys/min' },
  rejected_connections_per_minute: {
    label: 'Rejected connections',
    unit: 'connections/min',
  },
}

function getRedisHealthMetricValue(
  metric: RedisHealthMetric,
  snapshot: RedisHealthSnapshot
): number | null {
  switch (metric) {
    case 'memory_usage_percent':
      return snapshot.metrics.memoryUsagePercent
    case 'used_memory_megabytes':
      return snapshot.metrics.usedMemoryMegabytes ?? null
    case 'resident_memory_megabytes':
      return snapshot.metrics.residentMemoryMegabytes ?? null
    case 'cpu_usage_percent':
      return snapshot.metrics.cpuUsagePercent
    case 'memory_fragmentation_ratio':
      return snapshot.metrics.memoryFragmentationRatio
    case 'connected_clients_percent':
      return snapshot.metrics.connectedClientsPercent
    case 'blocked_clients':
      return snapshot.metrics.blockedClients
    case 'evicted_keys_per_minute':
      return snapshot.metrics.evictedKeysPerMinute
    case 'rejected_connections_per_minute':
      return snapshot.metrics.rejectedConnectionsPerMinute
  }
}

function formatRedisHealthValue(value: number, unit: string): string {
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '')
  if (unit === '%') return `${formatted}%`
  if (unit === 'ratio') return `${formatted}×`
  return `${formatted} ${unit}`
}

export function evaluateRedisHealth(
  config: RedisHealthConfig,
  snapshot: RedisHealthSnapshot
): AlertEvaluation {
  const value = getRedisHealthMetricValue(config.metric, snapshot)
  const meta = REDIS_HEALTH_METRIC_META[config.metric]
  const belowFragmentationByteFloor =
    config.metric === 'memory_fragmentation_ratio' &&
    snapshot.metrics.memoryFragmentationBytes !== null &&
    snapshot.metrics.memoryFragmentationBytes < MIN_FRAGMENTATION_BYTES

  const context = {
    metric: config.metric,
    value,
    threshold: config.threshold,
    unit: meta.unit,
    capturedAt: snapshot.capturedAt,
    memoryCapacitySource: snapshot.memoryCapacitySource,
    metricUnavailable: value === null,
    belowFragmentationByteFloor,
    ...snapshot.metrics,
  }

  if (value === null || belowFragmentationByteFloor) {
    return { triggered: false, available: value !== null, summary: '', context }
  }

  const triggered = value >= config.threshold
  return {
    triggered,
    available: true,
    summary: triggered
      ? `${meta.label} is ${formatRedisHealthValue(value, meta.unit)} on ${snapshot.connectionName} (threshold: ≥ ${formatRedisHealthValue(config.threshold, meta.unit)})`
      : '',
    context,
  }
}

export function evaluateRedisHealthRule(
  rule: AlertRule,
  snapshot: RedisHealthSnapshot
): AlertEvaluation {
  const parsed = redisHealthConfigSchema.safeParse(rule.config ?? {})
  if (!parsed.success) {
    return {
      triggered: false,
      available: false,
      summary: `Invalid config for rule ${rule.id}: ${parsed.error.message}`,
      context: {},
    }
  }
  return evaluateRedisHealth(parsed.data, snapshot)
}

/** How far back the points go that are read in every poll, whatever the workers keep. */
export const METRICS_READ_MINUTES = 60

/** Older metrics may be left from workers that no longer collect them. */
const METRICS_IN_USE_MS = 24 * 60 * MINUTE_MS

const NO_PLAN: HistoryPlan = { failureMinutes: 0, countCompletions: false, trackWork: false }

/** What has to be remembered about a queue for these rules. */
export function planHistory(rules: AlertRule[]): HistoryPlan {
  const signals = planSignals(rules)
  const plan: HistoryPlan = signals ? { ...NO_PLAN, signals } : { ...NO_PLAN }
  for (const rule of rules) {
    if (rule.type === 'queue_stalled') plan.trackWork = true
    if (rule.type !== 'failure_threshold' && rule.type !== 'failure_rate') continue
    const schema =
      rule.type === 'failure_rate' ? failureRateConfigSchema : failureThresholdConfigSchema
    const parsed = schema.safeParse(rule.config ?? {})
    if (!parsed.success) continue
    plan.failureMinutes = Math.max(plan.failureMinutes, effectiveWindow(parsed.data.windowMinutes))
    if (rule.type === 'failure_rate') plan.countCompletions = true
  }
  return plan
}

const effectiveWindow = (minutes: number) => Math.min(minutes, MAX_WINDOW_MINUTES)

/**
 * The points belong to the minutes before `prevTS`, which can lie far back on an idle queue. The
 * oldest minute the window touches began before it, so it only raises what there may be `atMost`.
 * So does the oldest point: after a silence longer than `maxDataPoints`, BullMQ stores all jobs from
 * before it there, however old they are.
 */
export function countMetrics(series: MetricSeries, now: number, windowMinutes: number) {
  const minuteOf = (time: number) => Math.floor(time / MINUTE_MS)
  const first = minuteOf(now - windowMinutes * MINUTE_MS)
  if (!series.prevTS) return { count: 0, atMost: 0, active: false, covered: false }
  const newest = Math.min(minuteOf(series.prevTS), minuteOf(now))
  if (newest < first) return { count: 0, atMost: 0, active: false, covered: true }
  let count = 0
  let atMost = 0
  const add = (minute: number, value: number, isDated = true) => {
    if (minute > first && isDated) count += value
    if (minute >= first) atMost += value
  }
  add(newest, Math.max(0, series.count - (series.prevCount ?? series.count)))
  series.dataPoints.forEach((value, index) => {
    add(newest - 1 - index, value, index < series.dataPoints.length - 1)
  })
  return { count, atMost, active: true, covered: newest - series.dataPoints.length <= first }
}

/** Failed and completed jobs of the window, and how far these numbers can be relied on. */
function measureWindow(
  snapshot: QueueSnapshot,
  history: QueueHistory,
  now: number,
  minutes: number
) {
  const windowMinutes = effectiveWindow(minutes)
  const windowStart = now - windowMinutes * MINUTE_MS
  const counted = countInWindow(history, now, windowMinutes)
  const failedMetrics = countMetrics(snapshot.failedMetrics, now, windowMinutes)
  const completedMetrics = countMetrics(snapshot.completedMetrics, now, windowMinutes)

  const watched = history.failuresFrom <= windowStart
  const failed = Math.max(counted.failed, failedMetrics.count)
  // Metrics that show fewer failures than we counted ourselves are not collected by every worker.
  const failedAtMost = Math.max(
    failed,
    Math.min(
      watched ? counted.failedAtMost : Number.POSITIVE_INFINITY,
      failedMetrics.active && failedMetrics.covered && failedMetrics.atMost >= counted.failed
        ? failedMetrics.atMost
        : Number.POSITIVE_INFINITY
    )
  )
  const scanned =
    history.scan !== null && history.scan.to === now && history.scan.from <= windowStart
  // Metrics see completed jobs that are removed at once, but only if every worker collects them.
  // If they missed failures, they will have missed completions too.
  const recent = Math.min(windowMinutes, snapshot.failedMetrics.dataPoints.length)
  const metricsComplete =
    failedMetrics.active &&
    recent > 0 &&
    countMetrics(snapshot.failedMetrics, now, recent).atMost >=
      0.9 * countInWindow(history, now, recent).failed
  const completed = Math.max(counted.completed, completedMetrics.count)
  const historyComplete =
    scanned ||
    (metricsComplete &&
      history.completionsFrom !== null &&
      Math.max(history.completionsFrom, history.failuresFrom) <= windowStart)
  const seriesComplete =
    metricsComplete &&
    failedMetrics.covered &&
    (completedMetrics.covered || !snapshot.completedMetrics.prevTS)
  const completedAtMost = Math.max(
    completed,
    Math.min(
      historyComplete ? counted.completedAtMost : Number.POSITIVE_INFINITY,
      seriesComplete ? completedMetrics.atMost : Number.POSITIVE_INFINITY
    )
  )

  return { failed, failedAtMost, completed, completedAtMost, watched }
}

/** For callers that have no history yet: what the totals of the last check can tell. */
function historyOf(
  rule: Pick<AlertRule, 'id' | 'type' | 'config'>,
  snapshot: QueueSnapshot,
  cursor: CursorState | null,
  capturedAt: Date
): QueueHistory {
  return (
    snapshot.history ??
    advanceHistory({
      previous: null,
      cursor,
      snapshot,
      capturedAt,
      plan: planHistory([rule as AlertRule]),
    })
  )
}

function minutesSince(cursor: CursorState | null, capturedAt: Date): number | null {
  return cursor ? (capturedAt.getTime() - cursor.lastCheckedAt.getTime()) / MINUTE_MS : null
}

const NOT_WATCHED_YET = 'Durabull has not watched this queue for the whole window yet.'
const TURN_ON_METRICS =
  'Turn on metrics on every worker of this queue, or let the queue keep events.'
const FAILURES_UNKNOWN =
  'There may have been more failures in this window than Durabull could count: the queue keeps only its last few failed jobs, or was not watched all the time.'

/**
 * failure_threshold: ">= N failures within M minutes", counted over the whole window rather than
 * since the last poll. The count is never too high beyond the resolution of the history, so it
 * can fire before the queue has been watched for the whole window. The all-clear needs certainty.
 */
export function evaluateFailureThreshold(
  config: FailureThresholdConfig,
  snapshot: QueueSnapshot,
  cursor: CursorState | null,
  capturedAt = new Date()
): AlertEvaluation {
  const history = historyOf(
    { id: '', type: 'failure_threshold', config },
    snapshot,
    cursor,
    capturedAt
  )
  const window = measureWindow(snapshot, history, capturedAt.getTime(), config.windowMinutes)
  const triggered = window.failed >= config.count
  const available = triggered || window.failedAtMost < config.count

  return {
    triggered,
    available,
    summary: triggered
      ? `${window.failed} jobs failed in ${snapshot.queueName} (last ${config.windowMinutes} min, threshold: ${config.count})`
      : available
        ? ''
        : (describeUnread(snapshot) ?? (window.watched ? FAILURES_UNKNOWN : NOT_WATCHED_YET)),
    context: {
      // Webhook receivers know both names.
      delta: window.failed,
      failuresInWindow: window.failed,
      currentFailed: snapshot.jobCounts.failed,
      previousFailed: cursor?.lastFailedCount ?? 0,
      threshold: config.count,
      windowMinutes: config.windowMinutes,
      minutesSinceLastCheck: minutesSince(cursor, capturedAt),
    },
  }
}

/**
 * failure_rate: "more than X% of the jobs that finished within M minutes failed".
 */
export function evaluateFailureRate(
  config: FailureRateConfig,
  snapshot: QueueSnapshot,
  cursor: CursorState | null = null,
  capturedAt = new Date()
): AlertEvaluation {
  const history = historyOf({ id: '', type: 'failure_rate', config }, snapshot, cursor, capturedAt)
  const window = measureWindow(snapshot, history, capturedAt.getTime(), config.windowMinutes)
  const totalProcessed = window.failed + window.completed
  const rate = totalProcessed > 0 ? window.failed / totalProcessed : 0
  const { certain, possible } = checkRate(config, window)
  const triggered = certain
  const available = certain || !possible
  const uncounted = !available && canExceedRate(config, window.failed, window)
  const needsSetup = uncounted && isBlind(history, snapshot, capturedAt.getTime())

  return {
    triggered,
    available,
    summary: triggered
      ? `${(rate * 100).toFixed(1)}% failure rate in ${snapshot.queueName} (${window.failed}/${totalProcessed} jobs, threshold: ${(config.rate * 100).toFixed(0)}%)`
      : available
        ? ''
        : (describeUnread(snapshot) ??
          (uncounted
            ? needsSetup
              ? `The queue keeps no events and its workers collect no metrics, so completed jobs cannot be counted and the failure rate is unknown. ${TURN_ON_METRICS}`
              : describeUncounted(snapshot, capturedAt.getTime(), config.windowMinutes)
            : window.watched
              ? FAILURES_UNKNOWN
              : NOT_WATCHED_YET)),
    ...(needsSetup ? { needsSetup } : {}),
    context: {
      rate,
      failedInWindow: window.failed,
      completedInWindow: window.completed,
      totalProcessed,
      minSample: config.minSample,
      threshold: config.rate,
      windowMinutes: config.windowMinutes,
    },
  }
}

function describeUncounted(snapshot: QueueSnapshot, now: number, windowMinutes: number): string {
  const { active, covered } = countMetrics(snapshot.completedMetrics, now, windowMinutes)
  if (!active || covered) {
    return 'The completed jobs of this window cannot be counted yet, so the failure rate is unknown.'
  }
  return windowMinutes > METRICS_READ_MINUTES
    ? `Durabull reads the metrics of the last ${METRICS_READ_MINUTES} minutes only, and the events of this queue do not cover the whole window either, so the failure rate is unknown. Durabull can tell once it has watched the queue for ${windowMinutes} minutes, if every worker collects metrics. A shorter window or a longer event stream (streams.events.maxLen) can be decided sooner.`
    : `The metrics of this queue do not reach back over the whole window yet, and its events do not either, so the failure rate is unknown. If this stays so, set metrics.maxDataPoints to at least ${windowMinutes} on every worker.`
}

const describeUnread = ({ eventsError }: QueueSnapshot) =>
  eventsError && `The events of this queue could not be read, so nobody can be sure. ${eventsError}`

type RateWindow = Omit<ReturnType<typeof measureWindow>, 'watched'>

/** Whether some number of completed jobs within the limits, with these failures, meets the rule. */
function canExceedRate(
  { rate, minSample }: FailureRateConfig,
  failed: number,
  { completed, completedAtMost }: Pick<RateWindow, 'completed' | 'completedAtMost'>
): boolean {
  if (!Number.isFinite(failed)) return true
  const fewest = Math.max(completed, minSample - failed)
  return fewest <= completedAtMost && failed > rate * (failed + fewest)
}

/** The rule is met if it is met by every number of jobs within the limits, and possible if by any. */
function checkRate(config: FailureRateConfig, window: RateWindow) {
  const { failed, completed, completedAtMost, failedAtMost } = window
  return {
    certain:
      failed + completed >= config.minSample && failed > config.rate * (failed + completedAtMost),
    possible: canExceedRate(config, failedAtMost, window),
  }
}

/**
 * queue_stalled: jobs wait or run, but none has finished for the configured time. Failed jobs
 * count as finished: such a queue has a problem, but it moves, and the failure rules cover it.
 */
export function evaluateQueueStalled(
  config: QueueStalledConfig,
  snapshot: QueueSnapshot,
  cursor: CursorState | null,
  capturedAt = new Date()
): AlertEvaluation {
  const history = historyOf({ id: '', type: 'queue_stalled', config }, snapshot, cursor, capturedAt)
  const now = capturedAt.getTime()
  const { waiting, active } = snapshot.jobCounts
  const windowMs = config.stalledMinutes * MINUTE_MS
  const work = waiting === 0 && active === 0 ? 'idle' : history.work
  const stillFor = work === null || work === 'idle' ? 0 : now - work.since
  const overdue = stillFor >= windowMs
  const { scan } = history
  // Metrics have to do if there are no events, or if new jobs pushed the older ones out of the
  // stream. They moved `since` on with every finished job.
  const confirmed =
    scan !== null &&
    scan.to === now &&
    (scan.from <= now - windowMs || ((scan.empty || scan.trimmed) && hasMetrics(snapshot, now)))
  const triggered = overdue && confirmed
  const available = work === 'idle' || (overdue ? confirmed : work?.known === true)
  const needsSetup = !available && overdue && isBlind(history, snapshot, now)

  return {
    triggered,
    available,
    summary: triggered
      ? `${snapshot.queueName} appears stalled: ${waiting} waiting, ${active} active, 0 completions in last ${config.stalledMinutes} min`
      : available
        ? ''
        : overdue
          ? needsSetup
            ? `The queue looks stalled, but it keeps no events and its workers collect no metrics, so finished jobs could have been missed. ${TURN_ON_METRICS}`
            : (describeUnread(snapshot) ??
              'The queue looks stalled, but its event stream does not reach back far enough to be sure.')
          : NOT_WATCHED_YET,
    ...(needsSetup ? { needsSetup } : {}),
    context: {
      waiting,
      active,
      completedInWindow: triggered
        ? 0
        : countMetrics(snapshot.completedMetrics, now, config.stalledMinutes).count,
      completionDelta: cursor
        ? Math.max(0, snapshot.jobCounts.completed - cursor.lastCompletedCount)
        : 0,
      stalledMinutes: config.stalledMinutes,
      minutesWithoutProgress: Math.floor(stillFor / MINUTE_MS),
      minutesSinceLastCheck: minutesSince(cursor, capturedAt),
    },
  }
}

const hasMetrics = (snapshot: QueueSnapshot, now: number) =>
  Math.max(snapshot.completedMetrics.prevTS ?? 0, snapshot.failedMetrics.prevTS ?? 0) >
  now - METRICS_IN_USE_MS

/** Neither events nor metrics: nobody can tell how many jobs have finished, however long we wait. */
const isBlind = ({ scan }: QueueHistory, snapshot: QueueSnapshot, now: number) =>
  scan?.empty === true && scan.to === now && !hasMetrics(snapshot, now)

/** Not while a queue is so new to us that there may have been any number of failures. */
const isWorthALook = (window: { watched: boolean; failedAtMost: number }) =>
  window.watched || Number.isFinite(window.failedAtMost)

/**
 * How many minutes of the queue's events a rule needs to see before it may act, or null if it has
 * nothing to act on, or needs no confirmation.
 */
export function windowToConfirm(
  rule: AlertRule,
  snapshot: QueueSnapshot,
  now: number
): number | null {
  const { history } = snapshot
  if (!history) return null
  if (rule.type === 'queue_stalled') {
    const parsed = queueStalledConfigSchema.safeParse(rule.config ?? {})
    if (!parsed.success || history.work === null || history.work === 'idle') return null
    const { stalledMinutes } = parsed.data
    // A held queue is asked every time, or nobody would know when it resumed.
    return history.work.held || now - history.work.since >= stalledMinutes * MINUTE_MS
      ? stalledMinutes
      : null
  }
  if (rule.type === 'failure_threshold') {
    const parsed = failureThresholdConfigSchema.safeParse(rule.config ?? {})
    if (!parsed.success) return null
    const { count, windowMinutes } = parsed.data
    const window = measureWindow(snapshot, history, now, windowMinutes)
    return isWorthALook(window) && window.failed < count && window.failedAtMost >= count
      ? effectiveWindow(windowMinutes)
      : null
  }
  if (rule.type === 'failure_rate') {
    const parsed = failureRateConfigSchema.safeParse(rule.config ?? {})
    if (!parsed.success) return null
    const window = measureWindow(snapshot, history, now, parsed.data.windowMinutes)
    const { certain, possible } = checkRate(parsed.data, window)
    // A queue that was not watched long enough is worth a look only if its failures are enough.
    const unknown =
      !certain &&
      possible &&
      (isWorthALook(window) || canExceedRate(parsed.data, window.failed, window))
    return unknown ? effectiveWindow(parsed.data.windowMinutes) : null
  }
  return null
}

function invalidConfig(rule: AlertRule, error: z.ZodError): AlertEvaluation {
  return {
    triggered: false,
    available: false,
    summary: `Invalid config for rule ${rule.id}: ${error.message}`,
    context: {},
  }
}

export function evaluateRule(
  rule: AlertRule,
  snapshot: QueueSnapshot,
  cursor: CursorState | null,
  capturedAt = new Date()
): AlertEvaluation {
  const config = (rule.config ?? {}) as Record<string, unknown>

  switch (rule.type) {
    case 'failure_threshold': {
      const parsed = failureThresholdConfigSchema.safeParse(config)
      if (!parsed.success) return invalidConfig(rule, parsed.error)
      return evaluateFailureThreshold(parsed.data, snapshot, cursor, capturedAt)
    }
    case 'failure_rate': {
      const parsed = failureRateConfigSchema.safeParse(config)
      if (!parsed.success) return invalidConfig(rule, parsed.error)
      return evaluateFailureRate(parsed.data, snapshot, cursor, capturedAt)
    }
    case 'queue_stalled': {
      const parsed = queueStalledConfigSchema.safeParse(config)
      if (!parsed.success) return invalidConfig(rule, parsed.error)
      return evaluateQueueStalled(parsed.data, snapshot, cursor, capturedAt)
    }
    case 'workers_missing': {
      const parsed = workersMissingConfigSchema.safeParse(config)
      if (!parsed.success) return invalidConfig(rule, parsed.error)
      return evaluateWorkersMissing(parsed.data, snapshot, capturedAt.getTime())
    }
    case 'backlog': {
      const parsed = backlogConfigSchema.safeParse(config)
      if (!parsed.success) return invalidConfig(rule, parsed.error)
      return evaluateBacklog(parsed.data, snapshot, capturedAt.getTime())
    }
    case 'schedule_missed': {
      const parsed = scheduleMissedConfigSchema.safeParse(config)
      if (!parsed.success) return invalidConfig(rule, parsed.error)
      return evaluateScheduleMissed(parsed.data, snapshot, capturedAt.getTime())
    }
    case 'job_failed':
      return {
        triggered: false,
        summary:
          'job_failed rules are evaluated by the failed-job scan and are not supported by this live test yet.',
        context: { unsupportedLiveTest: true },
      }
    case 'redis_health':
      return {
        triggered: false,
        summary: 'redis_health rules require a connection-level Redis INFO snapshot.',
        context: { unsupportedQueueSnapshot: true },
      }
    default:
      // After a rollback, rules of a newer release are still there. Not knowing a condition does not
      // mean that it cleared, so their incidents stay open.
      return {
        triggered: false,
        available: false,
        summary: `Unknown rule type: ${rule.type}`,
        context: {},
      }
  }
}
