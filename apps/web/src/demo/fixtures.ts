/**
 * Invented example data shared by the demo and the Storybook catalog. Never
 * load database or .env data here. Everything is a function of `now`, so the
 * same moment always gives the same data and it never looks old.
 */
import type {
  QueueHistoryPoint,
  QueueHistoryResponse,
} from '@/components/analytics/queue-history-types'
import type { RedisHealthHistoryResponse } from '@/components/analytics/redis-health-types'
import type { AlertEventRecord, AlertRuleRecord } from '@/hooks/use-alerts'
import type { QueueNativeMetricsResponse } from '@/hooks/use-queues'

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export const DEMO_CONNECTION_ID = 'demo-redis'
export const DEMO_STAGING_ID = 'demo-staging'
export const DEMO_ORG_SLUG = 'acme'

const iso = (time: number) => new Date(time).toISOString()

const providerStack = [
  'Error: Demo email provider returned HTTP 503.',
  '    at EmailClient.send (/app/src/lib/email-client.ts:88:13)',
  '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
  '    at async sendReceipt (/app/src/workers/receipts.ts:42:20)',
  '    at async Worker.processJob (/app/node_modules/bullmq/dist/esm/classes/worker.js:519:28)',
].join('\n')

const timeoutStack = [
  'Error: Demo email provider timed out after 10000ms.',
  '    at Timeout._onTimeout (/app/src/lib/email-client.ts:61:16)',
  '    at listOnTimeout (node:internal/timers:588:17)',
  '    at process.processTimers (node:internal/timers:523:7)',
].join('\n')

/** Records the demo and the catalog have in common, as they look at `now`. */
export function createFixtures(now: number) {
  const user = {
    id: 'demo-user',
    name: 'Alex Morgan',
    email: 'alex@example.com',
    image: null,
    emailVerified: true,
    createdAt: new Date(now - 280 * DAY),
  }
  const organization = {
    id: 'demo-org',
    name: 'Acme Operations',
    slug: DEMO_ORG_SLUG,
    logo: null,
    createdAt: new Date(now - 280 * DAY),
  }
  const connection = {
    organizationId: organization.id,
    prefix: 'bull',
    createdAt: iso(now - 280 * DAY),
    updatedAt: iso(now - 280 * DAY),
    source: 'database',
  }
  const connections = [
    {
      ...connection,
      id: DEMO_CONNECTION_ID,
      name: 'Production',
      environment: 'production' as const,
      isDefault: true,
      redisUrl: 'redis://localhost:6379',
    },
    {
      ...connection,
      id: DEMO_STAGING_ID,
      name: 'Staging',
      environment: 'staging' as const,
      isDefault: false,
      redisUrl: 'redis://localhost:6380',
    },
  ]
  const payload = {
    orderId: 'order-1042',
    recipient: 'customer@example.com',
    items: [{ sku: 'durabull-shirt', quantity: 2 }],
    metadata: { source: 'storefront', sandbox: true },
  }
  const job = {
    id: 'job-1042',
    name: 'send-receipt',
    queueName: 'email:receipts',
    status: 'failed',
    data: payload,
    opts: { attempts: 3, backoff: { type: 'exponential', delay: 1000 } },
    progress: 0,
    attemptsMade: 3,
    maxAttempts: 3,
    failedReason: 'Demo email provider returned HTTP 503.',
    stacktraceCount: 3,
    timestamp: now,
    processedOn: now + 1000,
    finishedOn: now + 2000,
    delay: 0,
    priority: 0,
    returnvalue: null,
    // Oldest attempt first, as BullMQ stores them.
    stacktrace: [timeoutStack, providerStack, providerStack],
  }
  const rule: AlertRuleRecord = {
    id: 'demo-rule',
    organizationId: organization.id,
    connectionId: DEMO_CONNECTION_ID,
    queueName: null,
    queueFilterMode: 'include',
    filterQueueNames: ['email:receipts'],
    name: 'Receipt delivery failures',
    type: 'failure_threshold',
    config: { count: 5, windowMinutes: 5 },
    enabled: true,
    notificationChannels: [{ type: 'email', target: 'ops@example.com' }],
    cooldownMinutes: 30,
    mutedUntil: null,
    state: 'active',
    createdAt: iso(now - 90 * DAY),
    updatedAt: iso(now - 90 * DAY),
  }
  const event: AlertEventRecord = {
    id: 'demo-incident',
    alertRuleId: rule.id,
    organizationId: organization.id,
    connectionId: DEMO_CONNECTION_ID,
    queueName: 'email:receipts',
    type: 'failure_threshold',
    status: 'firing',
    summary: '7 receipt deliveries failed within 5 minutes',
    context: { failureCount: 7, windowMinutes: 5 },
    firedAt: iso(now),
    resolvedAt: null,
    notificationSentAt: null,
    acknowledgedAt: null,
    acknowledgedBy: null,
    acknowledgedByName: null,
    deliveries: [],
  }
  const destination = { organizationId: organization.id, enabled: true }
  const destinations = [
    {
      ...destination,
      id: 'demo-destination',
      name: 'Operations email',
      type: 'email' as const,
      config: { target: 'ops@example.com' },
      createdAt: iso(now - 90 * DAY),
      updatedAt: iso(now - 90 * DAY),
    },
    {
      ...destination,
      id: 'demo-pagerduty-destination',
      name: 'PagerDuty on-call',
      type: 'pagerduty' as const,
      config: { region: 'eu' as const },
      secretConfigured: true,
      secretLast4: '9f3c',
      inUseByRuleCount: 1,
      createdAt: iso(now - 20 * DAY),
      updatedAt: iso(now - 20 * DAY),
    },
    {
      ...destination,
      id: 'demo-slack-destination',
      name: 'Slack #alerts',
      type: 'slack' as const,
      config: {
        channelId: 'C0ALERTS',
        channelName: 'alerts',
        mention: 'here',
        userGroupIds: ['S0ONCALL'],
        threadUpdates: true,
      },
      inUseByRuleCount: 2,
      createdAt: iso(now - 40 * DAY),
      updatedAt: iso(now - 40 * DAY),
    },
  ]
  const scheduler = {
    schedulerId: 'daily-summary',
    queueName: 'email:receipts',
    jobName: 'send-summary',
    pattern: '0 9 * * *',
    timezone: 'UTC',
    // The next 09:00 UTC, which is what the pattern above says.
    nextRun: Math.floor((now - 9 * HOUR) / DAY) * DAY + DAY + 9 * HOUR,
    enabled: true,
    iterationCount: 32,
    recentFailedCount: 1,
    lastFailedAt: now,
    data: payload,
    templateOptions: { attempts: 3 },
  }
  const discovery = {
    runId: null,
    running: false,
    startedAt: now - 2000,
    completedAt: now - 1000,
    lastError: null,
    scanCount: 1,
    scannedPages: 1,
    confirmedThisRun: 3,
    removedThisRun: 0,
    indexed: { total: 3, confirmed: 3, pending: 0, lastDiscoveredAt: now - 1000 },
  }
  return {
    user,
    organization,
    connections,
    payload,
    job,
    rule,
    event,
    destinations,
    scheduler,
    discovery,
  }
}

/** A repeatable value from 0 up to 1 for one position in a series. */
export function noise(seed: number): number {
  const value = Math.sin(seed * 12.9898) * 43758.5453
  return value - Math.floor(value)
}

interface MetricsInput {
  queueName: string
  now: number
  /** `null` asks for the retained points between `start` and `end` instead. */
  windowMinutes: number | null
  /** Positions in the history, newest first, as BullMQ counts them; -1 is the oldest. */
  start?: number
  end?: number
  /** Jobs finished per minute, on average. */
  rate: number
  /** Failures in the minute that began `minutesAgo` minutes ago. */
  failuresAt: (minutesAgo: number) => number
  /** Changes the completions of the minute that began at `timestamp`. */
  adjustCompleted?: (completed: number, timestamp: number) => number
  /** When counting began. Lifetime totals only grow from there. */
  openedAt?: number
  counts: QueueNativeMetricsResponse['counts']
  isPaused?: boolean
  workers?: QueueNativeMetricsResponse['queue']['workers']
  schedulersCount?: number
  controls?: QueueNativeMetricsResponse['controls']
  priorities?: QueueNativeMetricsResponse['priorities']
  includePrometheus?: boolean
}

/** BullMQ keeps as many minutes as the worker asks for; these workers ask for a day. */
const RETAINED_METRIC_MINUTES = 24 * 60
export const BULLMQ_VERSION = 'bullmq:5.67.2'
export const MAX_EVENTS = 10_000

export function createQueueMetrics(input: MetricsInput): QueueNativeMetricsResponse {
  const { queueName, windowMinutes, rate, counts, start = 0 } = input
  const lastMinute = Math.floor(input.now / MINUTE) * MINUTE
  const pointAt = (minutesAgo: number): QueueNativeMetricsResponse['series']['points'][number] => {
    const timestamp = lastMinute - minutesAgo * MINUTE
    // One wave a day, so long windows show a shape rather than a flat band.
    const wave = 1 + 0.35 * Math.sin((timestamp / DAY) * 2 * Math.PI)
    const usual = Math.round(rate * wave * (0.8 + 0.4 * noise((timestamp / MINUTE) % 10_007)))
    const completed = input.adjustCompleted?.(usual, timestamp) ?? usual
    const failed = input.failuresAt(minutesAgo)
    const total = completed + failed
    return {
      timestamp,
      metricIndex: minutesAgo - start,
      minuteOffset: minutesAgo,
      completed,
      failed,
      total,
      successRate: total === 0 ? 1 : completed / total,
      failureRate: total === 0 ? 0 : failed / total,
    }
  }
  const openMinutes = Math.floor((input.now - (input.openedAt ?? input.now)) / MINUTE)
  // Newest first, and with the minutes that have left the history since then.
  const history = Array.from({ length: RETAINED_METRIC_MINUTES + openMinutes }, (_, index) =>
    pointAt(index)
  )
  const lifetime = (key: 'completed' | 'failed') =>
    history.reduce((sum, point) => sum + point[key], 0)
  const end = input.end ?? (windowMinutes === null ? -1 : windowMinutes - 1)
  const points = history
    .slice(start, end === -1 ? RETAINED_METRIC_MINUTES : Math.min(end + 1, RETAINED_METRIC_MINUTES))
    .reverse()
  const minutes = points.length
  const sum = (key: 'completed' | 'failed' | 'total') =>
    points.reduce((result, point) => result + point[key], 0)
  const active = (key: 'completed' | 'failed' | 'total') =>
    points.filter((point) => point[key] > 0).length
  const peak = (key: 'completed' | 'failed' | 'total') =>
    points.reduce((result, point) => Math.max(result, point[key]), 0)
  const streak = (key: 'completed' | 'failed') => {
    let longest = 0
    let current = 0
    for (const point of points) {
      current = point[key] > 0 ? current + 1 : 0
      longest = Math.max(longest, current)
    }
    return longest
  }
  const completed = sum('completed')
  const failed = sum('failed')
  const finished = completed + failed
  const share = (part: number, whole: number, empty = 0) => (whole === 0 ? empty : part / whole)
  const completedLifetime = Math.round(rate * 60 * 24 * 90) + lifetime('completed')
  const failedLifetime = Math.round(rate * 12) + lifetime('failed')
  const finishedLifetime = completedLifetime + failedLifetime
  const backlog =
    counts.waiting + counts.paused + counts.delayed + counts.prioritized + counts.waitingChildren
  const controls = input.controls ?? {
    rateLimitTtlMs: 0,
    rateLimited: false,
    globalConcurrency: null,
    globalRateLimit: null,
  }
  const series = (key: 'completed' | 'failed', total: number) => ({
    meta: { count: total, prevTS: lastMinute, prevCount: total - history[0][key] },
    data: points.map((point) => point[key]).reverse(),
    count: RETAINED_METRIC_MINUTES,
  })
  return {
    queueName,
    range: {
      granularityMinutes: 1,
      requestedWindowMinutes: windowMinutes,
      start,
      end,
      returnedPoints: minutes,
      newestFirst: false,
      retainedPoints: RETAINED_METRIC_MINUTES,
      oldestPointTimestamp: points.at(0)?.timestamp ?? null,
      newestPointTimestamp: points.at(-1)?.timestamp ?? null,
      latestPointAgeMs: minutes === 0 ? null : input.now - points[minutes - 1].timestamp,
      requestedWindowCoverage: windowMinutes === null ? null : Math.min(minutes / windowMinutes, 1),
    },
    series: {
      completed: series('completed', completedLifetime),
      failed: series('failed', failedLifetime),
      points,
      totals: {
        completedInWindow: completed,
        failedInWindow: failed,
        finishedInWindow: finished,
        minutesInWindow: minutes,
        minutesWithCompletionsInWindow: active('completed'),
        minutesWithFailuresInWindow: active('failed'),
        minutesWithFinishedJobsInWindow: active('total'),
        avgCompletedPerMinuteInWindow: share(completed, minutes),
        avgFailedPerMinuteInWindow: share(failed, minutes),
        avgFinishedPerMinuteInWindow: share(finished, minutes),
        peakCompletedPerMinuteInWindow: peak('completed'),
        peakFailedPerMinuteInWindow: peak('failed'),
        peakFinishedPerMinuteInWindow: peak('total'),
        longestFailureStreakMinutesInWindow: streak('failed'),
        longestCompletionStreakMinutesInWindow: streak('completed'),
        successRateInWindow: share(completed, finished, 1),
        failureRateInWindow: share(failed, finished),
        completedLifetime,
        failedLifetime,
        finishedLifetime,
        successRateLifetime: share(completedLifetime, finishedLifetime, 1),
        failureRateLifetime: share(failedLifetime, finishedLifetime),
        estimatedDrainMinutes: finished === 0 ? null : backlog / share(finished, minutes),
      },
    },
    queue: {
      isPaused: input.isPaused ?? false,
      isMaxed: controls.globalConcurrency !== null && counts.active >= controls.globalConcurrency,
      waitingToProcess: backlog,
      workersCount: input.workers?.length ?? 0,
      schedulersCount: input.schedulersCount ?? 0,
      workers: input.workers ?? [],
      queueEventsCount: 0,
      queueEvents: [],
    },
    counts,
    controls,
    priorities: input.priorities ?? { sampled: [], counts: {} },
    meta: {
      concurrency: controls.globalConcurrency,
      max: controls.globalRateLimit?.max ?? null,
      duration: controls.globalRateLimit?.durationMs ?? null,
      maxLenEvents: MAX_EVENTS,
      paused: input.isPaused ?? false,
      version: BULLMQ_VERSION,
    },
    prometheus: {
      included: input.includePrometheus ?? false,
      metrics: input.includePrometheus ? toPrometheus(queueName, counts) : null,
    },
    warnings: [],
  }
}

interface HistoryInput {
  now: number
  windowMinutes: number
  compare: boolean
  queues: Array<{
    rate: number
    counts: QueueNativeMetricsResponse['counts']
    failuresAt: (minutesAgo: number) => number
    /** Changes the completions of the minute that began at the timestamp. */
    adjustCompleted: (completed: number, timestamp: number) => number
    pauses: Array<{ from: number; to: number }>
  }>
}

/** What Durabull itself recorded about one or more queues, every five minutes. */
export function createQueueHistory(input: HistoryInput): QueueHistoryResponse {
  const { now, windowMinutes, compare, queues } = input
  const bucketMinutes =
    windowMinutes <= 24 * 60 && !compare ? 5 : Math.max(60, Math.ceil(windowMinutes / 18_000) * 60)
  const bucketMs = bucketMinutes * MINUTE
  const buckets = Math.floor((windowMinutes * MINUTE) / bucketMs)
  const end = Math.floor(now / bucketMs) * bucketMs
  const offsetDays = windowMinutes > 7 * 24 * 60 ? 14 : 7
  const requiredDays = Math.ceil(windowMinutes / (24 * 60)) + offsetDays

  const pointAt = (time: number): QueueHistoryPoint => {
    const wave = 1 + 0.35 * Math.sin((time / DAY) * 2 * Math.PI)
    const ripple = 0.85 + 0.3 * noise(Math.floor(time / bucketMs))
    const sum = (value: (queue: HistoryInput['queues'][number]) => number) =>
      queues.reduce((total, queue) => total + value(queue), 0)
    const lastMinute = Math.floor(now / MINUTE) * MINUTE
    const newest = Math.max(0, Math.floor((now - time) / MINUTE) - bucketMinutes + 1)
    /** The average for one minute of this bucket. */
    const perMinute = (value: (queue: HistoryInput['queues'][number], minute: number) => number) =>
      sum((queue) => {
        let total = 0
        for (let minute = newest; minute < newest + bucketMinutes; minute++) {
          total += value(queue, minute)
        }
        return total / bucketMinutes
      })
    const completed = perMinute((queue, minute) =>
      queue.adjustCompleted(queue.rate * wave * ripple, lastMinute - minute * MINUTE)
    )
    const failed = perMinute((queue, minute) => queue.failuresAt(minute))
    // Every list a job can wait in, as in the recorded samples.
    const backlog = sum(({ counts }) => counts.waiting + counts.paused + counts.prioritized)
    const waiting = Math.round(backlog * wave * ripple)
    // During a pause nothing leaves the queue, so its first job grows older.
    const pausedFor = queues.flatMap(({ pauses }) =>
      pauses.filter(({ from, to }) => from <= time && time < to).map(({ from }) => time - from)
    )
    const oldestMs = Math.max((30 + 40 * wave * ripple) * 1000, ...pausedFor)
    return {
      capturedAt: iso(time),
      sampleCount: bucketMinutes / 5,
      waiting,
      delayed: sum((queue) => queue.counts.delayed),
      active: sum((queue) => queue.counts.active),
      failed: sum((queue) => queue.counts.failed),
      oldestWaitingSeconds: waiting === 0 ? 0 : Math.round(oldestMs / 1000),
      addedPerMinute: Math.round((completed + failed) * 10) / 10,
      completedPerMinute: Math.round(completed * 10) / 10,
      failedPerMinute: Math.round(failed * 100) / 100,
    }
  }
  const seriesBefore = (offsetMs: number) =>
    Array.from({ length: buckets }, (_, index) =>
      pointAt(end - (buckets - 1 - index) * bucketMs - offsetMs)
    )
  return {
    collectionEnabled: true,
    sampleIntervalMinutes: 5,
    latestSampleAt: iso(Math.floor(now / (5 * MINUTE)) * 5 * MINUTE),
    coverage: {
      limit: 2_000,
      queueCount: queues.length,
      sampledQueues: queues.length,
      sampledThrough: null,
      readable: true,
      included: true,
    },
    range: {
      from: iso(end - (buckets - 1) * bucketMs),
      to: iso(end),
      bucketMinutes,
      totalBuckets: buckets,
      sampledBuckets: buckets,
    },
    completed: { status: 'available', reason: null },
    failed: { status: 'available', reason: null },
    uncountedQueues: 0,
    series: seriesBefore(0),
    previous:
      requiredDays > 30
        ? { available: false, reason: 'range', offsetDays, requiredDays }
        : { available: true, offsetDays, series: compare ? seriesBefore(offsetDays * DAY) : null },
    planHistoryDays: null,
    retentionDays: 30,
    rangeClamped: false,
  }
}

/** The text BullMQ exports for one queue. */
function toPrometheus(queueName: string, counts: QueueNativeMetricsResponse['counts']): string {
  return [
    '# HELP bullmq_job_count Number of jobs in the queue by state',
    '# TYPE bullmq_job_count gauge',
    ...Object.entries(counts).map(([key, count]) => {
      const state = key === 'waitingChildren' ? 'waiting-children' : key
      return `bullmq_job_count{queue="${queueName}", state="${state}"} ${count}`
    }),
  ].join('\n')
}

const GIB = 1024 ** 3

/** Memory climbs through the day and falls back after a nightly clean-up. */
export function createRedisHealth(
  now: number,
  windowMinutes: number,
  /** How busy this Redis is compared with the production one. */
  load = 1
): RedisHealthHistoryResponse {
  const end = Math.floor(now / MINUTE) * MINUTE
  const bucketMinutes = Math.max(1, Math.ceil(windowMinutes / 480))
  const buckets = Math.ceil(windowMinutes / bucketMinutes)
  const sampleAt = (time: number) => {
    const minute = Math.floor(time / MINUTE)
    const memoryUsagePercent = load * (54 + ((time % DAY) / DAY) * 16 + noise(minute) * 2)
    const usedMemoryBytes = Math.round((memoryUsagePercent / 100) * GIB)
    const connectedClients = Math.round(load * (116 + noise(minute + 7) * 14))
    return {
      capturedAt: iso(time),
      memoryUsagePercent,
      usedMemoryBytes,
      residentMemoryBytes: Math.round(usedMemoryBytes * 1.1),
      memoryCapacityBytes: GIB,
      cpuUsagePercent: load * (14 + noise(minute + 3) * 12),
      memoryFragmentationRatio: 1.1,
      memoryFragmentationBytes: Math.round(usedMemoryBytes * 0.1),
      connectedClientsPercent: connectedClients / 10,
      connectedClients,
      maxClients: 1000,
      blockedClients: Math.round(load * 6),
      evictedKeysPerMinute: 0,
      rejectedConnectionsPerMinute: 0,
    }
  }
  return {
    collectionEnabled: true,
    retentionDays: 30,
    staleAfterMs: 3 * MINUTE,
    planHistoryDays: null,
    rangeClamped: false,
    latest: { ...sampleAt(end), memoryCapacitySource: 'maxmemory' },
    thresholds: [
      {
        ruleId: 'demo-memory-rule',
        name: 'Memory pressure',
        metric: 'memory_usage_percent',
        threshold: 85,
      },
    ],
    range: {
      from: iso(end - windowMinutes * MINUTE),
      to: iso(end),
      bucketMinutes,
      aggregation: 'max',
      totalBuckets: buckets,
      sampledBuckets: buckets,
      coveragePercent: 100,
      expectedSampleIntervalMinutes: 1,
    },
    series: Array.from({ length: buckets }, (_, index) => ({
      ...sampleAt(end - (buckets - 1 - index) * bucketMinutes * MINUTE),
      sampleCount: bucketMinutes,
    })),
  }
}
