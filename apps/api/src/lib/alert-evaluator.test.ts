import { describe, expect, it } from 'bun:test'
import type { AlertRule } from '@durabull/dal'
import {
  type CursorState,
  evaluateFailureRate,
  evaluateFailureThreshold,
  evaluateQueueStalled,
  evaluateRedisHealth,
  evaluateRule,
  planHistory,
  type QueueSnapshot,
  windowToConfirm,
} from './alert-evaluator'
import { advanceHistory, type QueueHistory } from './alert-history'
import type { RedisHealthSnapshot } from './redis-health'
import { SimulatedQueue } from './simulated-queue'

function createSnapshot(overrides: Partial<QueueSnapshot> = {}): QueueSnapshot {
  return {
    queueName: 'email-send',
    connectionName: 'Primary Redis',
    jobCounts: {
      failed: 42,
      waiting: 0,
      active: 0,
      completed: 200,
    },
    failedMetrics: {
      count: 42,
      dataPoints: [3, 2, 4],
    },
    completedMetrics: {
      count: 200,
      dataPoints: [40, 35, 20],
    },
    ...overrides,
  }
}

/** BullMQ metrics whose newest point is the minute before `prevTS`, as the workers write them. */
function metrics(dataPoints: number[], prevTS = Date.now()) {
  const count = dataPoints.reduce((total, value) => total + value, 0)
  return { count, dataPoints, prevTS, prevCount: count }
}

const MINUTE = 60_000

/** A queue whose jobs have not moved since `since`, with events read for `scanned` minutes. */
function watched(since: number, now: number, scanned: number | null): QueueHistory {
  return {
    failuresFrom: since,
    completionsFrom: null,
    buckets: [],
    gap: null,
    metricCounts: { failed: 0, completed: 0 },
    newestFailure: null,
    work: { since, known: true },
    scan:
      scanned === null
        ? null
        : { from: now - scanned * MINUTE, to: now, until: now, trimmed: false, empty: false },
  }
}

describe('jobs of the minute in which the window begins', () => {
  // The window begins at 12:00:10. Newest first: 12:04, 12:03, 12:02, 12:01, 12:00, 11:59.
  const capturedAt = new Date('2026-03-02T12:05:10.000Z')
  const judge = (config: Record<string, number>, failed: number[], completed: number[]) => {
    const rule = { id: 'rate', type: 'failure_rate', config } as unknown as AlertRule
    const now = capturedAt.getTime()
    const snapshot = createSnapshot({
      failedMetrics: metrics(failed, now),
      completedMetrics: metrics(completed, now),
    })
    const history = advanceHistory({
      previous: null,
      cursor: null,
      snapshot,
      capturedAt,
      plan: planHistory([rule]),
    })
    const { triggered, available } = evaluateRule(rule, { ...snapshot, history }, null, capturedAt)
    return { triggered, available, scan: windowToConfirm(rule, { ...snapshot, history }, now) }
  }
  const half = { rate: 0.5, windowMinutes: 5, minSample: 10 }

  it('do not raise an alert if they may be enough completed ones', () => {
    // 91% without the 100 jobs of 12:00, 9% with them.
    expect(judge(half, [10, 0, 0, 0, 0, 0], [0, 0, 0, 1, 100, 0])).toEqual({
      triggered: false,
      available: false,
      scan: 5,
    })
  })

  it('do not hold back an alert that they cannot change', () => {
    expect(judge(half, [10, 0, 0, 0, 0, 0], [0, 0, 0, 1, 8, 0])).toEqual({
      triggered: true,
      available: true,
      scan: null,
    })
  })

  it('do not give the all-clear if they may complete the sample', () => {
    const config = { rate: 0.2, windowMinutes: 5, minSample: 20 }
    expect(judge(config, [5, 0, 0, 0, 15, 0], [1, 0, 0, 0, 0, 0])).toEqual({
      triggered: false,
      available: false,
      scan: 5,
    })
    expect(judge(config, [5, 0, 0, 0, 10, 0], [1, 0, 0, 0, 0, 0])).toEqual({
      triggered: false,
      available: true,
      scan: null,
    })
  })
})

describe('a queue that keeps only its last failed jobs', () => {
  // It is full, so its total did not move, whatever failed since the last poll.
  const capturedAt = new Date('2026-03-02T12:00:20.000Z')
  const now = capturedAt.getTime()
  const threshold = {
    id: 'threshold',
    type: 'failure_threshold',
    config: { count: 2, windowMinutes: 1 },
  } as unknown as AlertRule
  const none = { count: 0, dataPoints: [] }
  const snapshot = createSnapshot({
    jobCounts: { failed: 5, waiting: 0, active: 0, completed: 0 },
    failedMetrics: none,
    completedMetrics: none,
    newFailures: { count: 0, newest: now - 1_000 },
  })
  const cursor = {
    lastCheckedAt: new Date(now - MINUTE),
    lastFailedCount: 5,
    lastCompletedCount: 0,
  }
  const judge = (previous: QueueHistory | null) => {
    const history = advanceHistory({
      previous,
      cursor,
      snapshot,
      capturedAt,
      plan: planHistory([threshold]),
    })
    return evaluateRule(threshold, { ...snapshot, history }, cursor, capturedAt).available
  }

  it('is not called healthy before its newest failure is known', () => {
    // The cursor of an earlier release, and of a queue that had no failure rule yet.
    expect(judge(null)).toBe(false)
    const other = { ...watched(now - MINUTE, now - MINUTE, null), newestFailure: null }
    expect(judge(other)).toBe(false)
    expect(judge({ ...other, newestFailure: now - 1_000 })).toBe(true)
  })
})

describe('metrics that hold fewer minutes than the window', () => {
  it('do not date the jobs from before a long silence', () => {
    const capturedAt = new Date('2026-03-02T12:00:20.000Z')
    const now = capturedAt.getTime()
    const queue = new SimulatedQueue({ metrics: true, removeOnFail: true, maxDataPoints: 60 })
    queue.finish('failed', now - 300 * MINUTE, 31)
    queue.finish('failed', now - 1_000)
    const { count, data, prevTS, prevCount } = queue.metrics.failed
    expect(data).toHaveLength(60)
    const threshold = {
      id: 'threshold',
      type: 'failure_threshold',
      config: { count: 10, windowMinutes: 120 },
    } as unknown as AlertRule
    const snapshot = createSnapshot({
      jobCounts: { failed: 0, waiting: 0, active: 0, completed: 0 },
      failedMetrics: { count, dataPoints: data, prevTS, prevCount },
      completedMetrics: { count: 0, dataPoints: [] },
    })
    expect(evaluateRule(threshold, snapshot, null, capturedAt)).toMatchObject({
      triggered: false,
      context: { failuresInWindow: 1 },
    })
  })
})

describe('alert evaluator', () => {
  it('evaluates failure deltas against observation time when replay occurs later', () => {
    const capturedAt = new Date(Date.now() - 60 * 60_000)
    const cursor = {
      lastCheckedAt: new Date(capturedAt.getTime() - 60_000),
      lastFailedCount: 0,
      lastCompletedCount: 200,
    }
    const evaluation = evaluateFailureThreshold(
      { count: 5, windowMinutes: 5 },
      createSnapshot(),
      cursor,
      capturedAt
    )
    expect(evaluation.triggered).toBe(true)
    expect(evaluation.context.minutesSinceLastCheck).toBe(1)
  })

  it('does not count downtime after observation as a queue stall during replay', () => {
    const capturedAt = new Date(Date.now() - 60 * 60_000)
    const cursor = {
      lastCheckedAt: new Date(capturedAt.getTime() - 60_000),
      lastFailedCount: 0,
      lastCompletedCount: 200,
    }
    const snapshot = createSnapshot({
      jobCounts: { failed: 0, waiting: 10, active: 0, completed: 200 },
      completedMetrics: { count: 0, dataPoints: [] },
    })
    const evaluation = evaluateQueueStalled({ stalledMinutes: 5 }, snapshot, cursor, capturedAt)
    expect(evaluation.triggered).toBe(false)
    expect(evaluation.context.minutesSinceLastCheck).toBe(1)
  })

  it('fires a Redis health alert when a metric meets its threshold exactly', () => {
    const snapshot = {
      kind: 'redis_health',
      connectionName: 'Primary Redis',
      capturedAt: '2026-09-02T18:00:00.000Z',
      memoryCapacitySource: 'maxmemory',
      metrics: {
        memoryUsagePercent: 80,
        cpuUsagePercent: 42,
        memoryFragmentationRatio: 1.2,
        memoryFragmentationBytes: 20 * 1024 * 1024,
        connectedClientsPercent: 5,
        blockedClients: 0,
        evictedKeysPerMinute: 0,
        rejectedConnectionsPerMinute: 0,
        usedMemoryBytes: 80 * 1024 * 1024,
        memoryCapacityBytes: 100 * 1024 * 1024,
        connectedClients: 50,
        maxClients: 1000,
      },
      raw: { cpuSeconds: 10, evictedKeys: 0, rejectedConnections: 0 },
    } satisfies RedisHealthSnapshot

    const evaluation = evaluateRedisHealth(
      { metric: 'memory_usage_percent', threshold: 80 },
      snapshot
    )

    expect(evaluation.triggered).toBe(true)
    expect(evaluation.summary).toContain('Memory usage is 80%')
    expect(evaluation.context).toMatchObject({
      metric: 'memory_usage_percent',
      value: 80,
      threshold: 80,
    })
  })

  it('does not treat a high fragmentation ratio with tiny byte overhead as critical', () => {
    const snapshot = {
      kind: 'redis_health',
      connectionName: 'Primary Redis',
      capturedAt: '2026-09-02T18:00:00.000Z',
      memoryCapacitySource: 'maxmemory',
      metrics: {
        memoryUsagePercent: 50,
        cpuUsagePercent: null,
        memoryFragmentationRatio: 2,
        memoryFragmentationBytes: 2 * 1024 * 1024,
        connectedClientsPercent: 5,
        blockedClients: 0,
        evictedKeysPerMinute: null,
        rejectedConnectionsPerMinute: null,
        usedMemoryBytes: 50,
        memoryCapacityBytes: 100,
        connectedClients: 5,
        maxClients: 100,
      },
      raw: { cpuSeconds: 10, evictedKeys: 0, rejectedConnections: 0 },
    } satisfies RedisHealthSnapshot

    const evaluation = evaluateRedisHealth(
      { metric: 'memory_fragmentation_ratio', threshold: 1.5 },
      snapshot
    )

    expect(evaluation.triggered).toBe(false)
    expect(evaluation.context.belowFragmentationByteFloor).toBe(true)
  })

  it('keeps rate-based Redis health rules quiet until a previous sample exists', () => {
    const snapshot = {
      kind: 'redis_health',
      connectionName: 'Primary Redis',
      capturedAt: '2026-09-02T18:00:00.000Z',
      memoryCapacitySource: 'unknown',
      metrics: {
        memoryUsagePercent: null,
        cpuUsagePercent: null,
        memoryFragmentationRatio: null,
        memoryFragmentationBytes: null,
        connectedClientsPercent: null,
        blockedClients: null,
        evictedKeysPerMinute: null,
        rejectedConnectionsPerMinute: null,
        usedMemoryBytes: null,
        memoryCapacityBytes: null,
        connectedClients: null,
        maxClients: null,
      },
      raw: { cpuSeconds: 10, evictedKeys: 0, rejectedConnections: 0 },
    } satisfies RedisHealthSnapshot

    const evaluation = evaluateRedisHealth({ metric: 'cpu_usage_percent', threshold: 80 }, snapshot)

    expect(evaluation.triggered).toBe(false)
    expect(evaluation.available).toBe(false)
    expect(evaluation.summary).toBe('')
    expect(evaluation.context.metricUnavailable).toBe(true)
  })

  it('evaluates absolute Redis allocation when no maxmemory limit is configured', () => {
    const snapshot = {
      kind: 'redis_health',
      connectionName: 'Primary Redis',
      capturedAt: '2026-09-02T18:00:00.000Z',
      memoryCapacitySource: 'unknown',
      metrics: {
        memoryUsagePercent: null,
        cpuUsagePercent: null,
        memoryFragmentationRatio: null,
        memoryFragmentationBytes: null,
        connectedClientsPercent: null,
        blockedClients: 0,
        evictedKeysPerMinute: null,
        rejectedConnectionsPerMinute: null,
        usedMemoryBytes: 512 * 1024 * 1024,
        usedMemoryMegabytes: 512,
        residentMemoryBytes: 640 * 1024 * 1024,
        residentMemoryMegabytes: 640,
        memoryCapacityBytes: null,
        connectedClients: 5,
        maxClients: 100,
      },
      raw: { cpuSeconds: 10, evictedKeys: 0, rejectedConnections: 0 },
    } satisfies RedisHealthSnapshot

    const allocated = evaluateRedisHealth(
      { metric: 'used_memory_megabytes', threshold: 500 },
      snapshot
    )
    const resident = evaluateRedisHealth(
      { metric: 'resident_memory_megabytes', threshold: 700 },
      snapshot
    )

    expect(allocated).toMatchObject({ triggered: true, available: true })
    expect(allocated.summary).toContain('Memory allocated is 512 MiB')
    expect(resident).toMatchObject({ triggered: false, available: true })
  })

  it('fires failure threshold only on new failures beyond the cursor delta', () => {
    const cursor: CursorState = {
      lastFailedCount: 35,
      lastCompletedCount: 180,
      lastCheckedAt: new Date(Date.now() - 5 * 60_000),
    }

    const evaluation = evaluateFailureThreshold(
      { count: 5, windowMinutes: 5 },
      createSnapshot({
        jobCounts: { failed: 42, waiting: 0, active: 0, completed: 200 },
      }),
      cursor
    )

    expect(evaluation.triggered).toBe(true)
    expect(evaluation.context.delta).toBe(7)
  })

  it('uses the failed metrics of the window when no cursor exists yet', () => {
    const evaluation = evaluateFailureThreshold(
      { count: 5, windowMinutes: 5 },
      createSnapshot({
        jobCounts: { failed: 42, waiting: 0, active: 0, completed: 200 },
        failedMetrics: metrics([2, 3, 4, 0, 0, 0, 0, 100]),
      }),
      null
    )

    expect(evaluation.triggered).toBe(true)
    expect(evaluation.context.delta).toBe(9)
  })

  it('does not take metrics of an idle queue for recent failures', () => {
    const evaluation = evaluateFailureThreshold(
      { count: 5, windowMinutes: 5 },
      createSnapshot({ failedMetrics: metrics([20, 30, 40], Date.now() - 30 * MINUTE) }),
      null
    )
    expect(evaluation).toMatchObject({ triggered: false, available: false })
  })

  it('clamps negative failure deltas to zero', () => {
    const cursor: CursorState = {
      lastFailedCount: 90,
      lastCompletedCount: 180,
      lastCheckedAt: new Date(Date.now() - 5 * 60_000),
    }

    const evaluation = evaluateFailureThreshold(
      { count: 1, windowMinutes: 5 },
      createSnapshot({
        jobCounts: { failed: 42, waiting: 0, active: 0, completed: 200 },
      }),
      cursor
    )

    expect(evaluation.triggered).toBe(false)
    expect(evaluation.context.delta).toBe(0)
    expect(evaluation.summary).toBe('')
  })

  it('does not date failures found after a long gap into a shorter window', () => {
    const cursor: CursorState = {
      lastFailedCount: 10,
      lastCompletedCount: 100,
      lastCheckedAt: new Date(Date.now() - 120 * 60_000), // 2 hours ago (outside 5-min window)
    }

    const evaluation = evaluateFailureThreshold(
      { count: 5, windowMinutes: 5 },
      createSnapshot({
        jobCounts: { failed: 100, waiting: 0, active: 0, completed: 200 },
      }),
      cursor
    )

    expect(evaluation.triggered).toBe(false)
    expect(evaluation.context.delta).toBe(0)
  })

  it('counts only the metric points of the window for the failure rate', () => {
    const rate = (windowMinutes: number) =>
      evaluateFailureRate(
        { rate: 0.5, windowMinutes, minSample: 20 },
        createSnapshot({
          failedMetrics: metrics([10, 10, 10, 10, 10, ...Array(55).fill(0)]),
          completedMetrics: metrics([0, 0, 0, 0, 0, ...Array(55).fill(10)]),
        })
      )

    expect(rate(5)).toMatchObject({ triggered: true, context: { rate: 1, failedInWindow: 40 } })
    expect(rate(59)).toMatchObject({ triggered: false, available: true })
    expect(rate(59).context.rate).toBeCloseTo(50 / 580)
  })

  it('does not take the lifetime counts of BullMQ for those of the window', () => {
    const evaluation = evaluateFailureRate(
      { rate: 0.2, windowMinutes: 15, minSample: 20 },
      createSnapshot({
        failedMetrics: { count: 48, dataPoints: [] },
        completedMetrics: { count: 12, dataPoints: [] },
      })
    )

    expect(evaluation).toMatchObject({ triggered: false, context: { totalProcessed: 0 } })
  })

  it('does not fire failure rate alerts when the rate equals the threshold exactly', () => {
    const evaluation = evaluateFailureRate(
      { rate: 0.2, windowMinutes: 3, minSample: 20 },
      createSnapshot({
        failedMetrics: metrics([4, 6, 0, 0]),
        completedMetrics: metrics([10, 30, 0, 0]),
      })
    )

    expect(evaluation).toMatchObject({ triggered: false, available: true, context: { rate: 0.2 } })
  })

  it('skips failure rate alerts below the minimum sample threshold', () => {
    const evaluation = evaluateFailureRate(
      { rate: 0.05, windowMinutes: 3, minSample: 500 },
      createSnapshot({ failedMetrics: metrics([5, 5, 0]), completedMetrics: metrics([10, 10, 0]) })
    )

    expect(evaluation.triggered).toBe(false)
    expect(evaluation.context.totalProcessed).toBe(30)
  })

  it('leaves the failure rate undecided if completed jobs may be missing', () => {
    // 30 more in the failed set than a minute ago, no metrics, and no completed job to be seen.
    const evaluation = evaluateFailureRate(
      { rate: 0.2, windowMinutes: 5, minSample: 20 },
      createSnapshot({
        failedMetrics: { count: 0, dataPoints: [] },
        completedMetrics: { count: 0, dataPoints: [] },
      }),
      { lastFailedCount: 12, lastCompletedCount: 200, lastCheckedAt: new Date(Date.now() - MINUTE) }
    )

    expect(evaluation).toMatchObject({ triggered: false, available: false })
  })

  it('detects a stalled queue once its events confirm that nothing finished', () => {
    const now = new Date()
    const at = now.getTime()
    const cursor = {
      lastFailedCount: 42,
      lastCompletedCount: 220,
      lastCheckedAt: new Date(at - MINUTE),
    }
    const evaluate = (since: number, scanned: number | null) =>
      evaluateQueueStalled(
        { stalledMinutes: 10 },
        createSnapshot({
          jobCounts: { failed: 42, waiting: 8, active: 2, completed: 220 },
          completedMetrics: { count: 0, dataPoints: [] },
          history: watched(at - since * MINUTE, at, scanned),
        }),
        cursor,
        now
      )

    const stalled = evaluate(12, 10)
    expect(stalled).toMatchObject({ triggered: true, available: true })
    expect(stalled.summary).toContain('appears stalled')
    // The time between two polls is not what counts.
    expect(stalled.context.minutesSinceLastCheck).toBe(1)
    expect(evaluate(9, 10)).toMatchObject({ triggered: false, available: true })
    expect(evaluate(12, 9)).toMatchObject({ triggered: false, available: false })
    expect(evaluate(12, null)).toMatchObject({ triggered: false, available: false })
  })

  it('trusts metrics when new jobs push the old events out of the stream', () => {
    const now = new Date()
    const at = now.getTime()
    const read = watched(at - 20 * MINUTE, at, 1)
    const stalled = (completedMetrics: QueueSnapshot['completedMetrics']) =>
      evaluateQueueStalled(
        { stalledMinutes: 10 },
        createSnapshot({
          jobCounts: { failed: 0, waiting: 60_000, active: 0, completed: 0 },
          failedMetrics: { count: 0, dataPoints: [] },
          completedMetrics,
          history: { ...read, scan: read.scan && { ...read.scan, trimmed: true } },
        }),
        null,
        now
      )
    expect(stalled(metrics([5], at - 20 * MINUTE))).toMatchObject({ triggered: true })
    expect(stalled({ count: 0, dataPoints: [] })).toMatchObject({
      triggered: false,
      available: false,
    })
  })

  it('says what to do if waiting would never help', () => {
    const now = new Date()
    const at = now.getTime()
    const none: QueueSnapshot['completedMetrics'] = { count: 0, dataPoints: [] }
    const read = watched(at - 20 * MINUTE, at, 0)
    const queue = (
      empty: boolean,
      completedMetrics = none,
      buckets: QueueHistory['buckets'] = []
    ) =>
      createSnapshot({
        jobCounts: { failed: 42, waiting: 8, active: 2, completed: 0 },
        failedMetrics: none,
        completedMetrics,
        history: { ...read, buckets, scan: read.scan && { ...read.scan, empty } },
      })
    const stalled = (snapshot: QueueSnapshot) =>
      evaluateQueueStalled({ stalledMinutes: 10 }, snapshot, null, now)
    const rate = (snapshot: QueueSnapshot) =>
      evaluateFailureRate({ rate: 0.2, windowMinutes: 15, minSample: 5 }, snapshot, null, now)
    const failures = [{ at: at - MINUTE, failed: 10, completed: 0 }]

    for (const evaluation of [stalled(queue(true)), rate(queue(true, none, failures))]) {
      expect(evaluation).toMatchObject({ triggered: false, available: false, needsSetup: true })
      expect(evaluation.summary).toContain('keeps no events and its workers collect no metrics')
      expect(evaluation.summary).toContain('Turn on metrics on every worker')
    }
    // Here more events may come, or the metrics may fill up.
    for (const evaluation of [
      stalled(queue(false)),
      rate(queue(false, none, failures)),
      rate(queue(true, metrics([1, 1], at), failures)),
    ]) {
      expect(evaluation).toMatchObject({ triggered: false, available: false })
      expect(evaluation.needsSetup).toBeUndefined()
    }
    expect(rate(queue(true, metrics([1, 1], at), failures)).summary).toContain(
      'set metrics.maxDataPoints to at least 15'
    )
    // Only the last hour of metrics is read, so keeping more of them would not help.
    const { summary } = evaluateFailureRate(
      { rate: 0.2, windowMinutes: 240, minSample: 5 },
      queue(false, metrics(Array(61).fill(1), at), [
        { at: at - MINUTE, failed: 100, completed: 0 },
      ]),
      null,
      now
    )
    expect(summary).toContain('once it has watched the queue for 240 minutes')
    expect(summary).not.toContain('maxDataPoints')
  })

  it('says why the events could not be read', () => {
    const now = new Date('2026-03-02T08:00:00.000Z')
    const at = now.getTime()
    const eventsError = 'The Redis user is not allowed to run XREVRANGE.'
    const snapshot = createSnapshot({
      jobCounts: { failed: 42, waiting: 8, active: 2, completed: 0 },
      eventsError,
      history: {
        failuresFrom: at - 60 * MINUTE,
        completionsFrom: null,
        buckets: [{ at: at - MINUTE, failed: 10, completed: 0 }],
        gap: { from: at - 30 * MINUTE, to: at - 5 * MINUTE, failed: 0, completed: 0, lossy: true },
        metricCounts: { failed: 0, completed: 0 },
        newestFailure: null,
        work: { since: at - 20 * MINUTE, known: true },
        scan: null,
      },
    })
    for (const evaluation of [
      evaluateQueueStalled({ stalledMinutes: 10 }, snapshot, null, now),
      evaluateFailureRate({ rate: 0.2, windowMinutes: 15, minSample: 5 }, snapshot, null, now),
      evaluateFailureThreshold({ count: 20, windowMinutes: 15 }, snapshot, null, now),
    ]) {
      expect(evaluation).toMatchObject({ triggered: false, available: false })
      expect(evaluation.summary).toContain(
        `could not be read, so nobody can be sure. ${eventsError}`
      )
    }
  })

  it('does not take the first look at a queue for a stall', () => {
    const evaluation = evaluateQueueStalled(
      { stalledMinutes: 10 },
      createSnapshot({ jobCounts: { failed: 0, waiting: 8, active: 0, completed: 0 } }),
      null
    )
    expect(evaluation).toMatchObject({ triggered: false, available: false })
  })

  it('does not fire stalled alerts when new completions were observed since the last check', () => {
    const cursor: CursorState = {
      lastFailedCount: 5,
      lastCompletedCount: 210,
      lastCheckedAt: new Date(Date.now() - 20 * 60_000),
    }

    const evaluation = evaluateQueueStalled(
      { stalledMinutes: 10 },
      createSnapshot({
        jobCounts: { failed: 42, waiting: 8, active: 2, completed: 220 },
        completedMetrics: { count: 0, dataPoints: [0, 0, 0] },
      }),
      cursor
    )

    expect(evaluation.triggered).toBe(false)
    expect(evaluation.context.completionDelta).toBe(10)
  })

  it('does not fire stalled alerts before the configured time window elapses', () => {
    const cursor: CursorState = {
      lastFailedCount: 5,
      lastCompletedCount: 220,
      lastCheckedAt: new Date(Date.now() - 3 * 60_000),
    }

    const evaluation = evaluateQueueStalled(
      { stalledMinutes: 10 },
      createSnapshot({
        jobCounts: { failed: 42, waiting: 8, active: 2, completed: 220 },
        completedMetrics: { count: 0, dataPoints: [0, 0, 0] },
      }),
      cursor
    )

    expect(evaluation.triggered).toBe(false)
    expect(Number(evaluation.context.minutesSinceLastCheck)).toBeLessThan(10)
  })

  it('routes evaluateRule to the correct evaluator and handles unknown types safely', () => {
    const thresholdRule = {
      id: 'rule-threshold',
      organizationId: 'org-1',
      connectionId: 'conn-1',
      queueName: 'email-send',
      queueFilterMode: null,
      filterQueueNames: [],
      name: 'Failures',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      enabled: true,
      notificationChannels: [],
      cooldownMinutes: 30,
      mutedUntil: null,
      deletionRequestedAt: null,
      deletionRetryAt: null,
      deletionClaimToken: null,
      deletionClaimedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } satisfies AlertRule

    const thresholdEvaluation = evaluateRule(thresholdRule, createSnapshot(), {
      lastFailedCount: 35,
      lastCompletedCount: 180,
      lastCheckedAt: new Date(Date.now() - 5 * 60_000),
    })

    expect(thresholdEvaluation.triggered).toBe(true)

    const unknownEvaluation = evaluateRule(
      {
        ...thresholdRule,
        type: 'totally_unknown' as AlertRule['type'],
      },
      createSnapshot(),
      null
    )

    expect(unknownEvaluation).toEqual({
      triggered: false,
      available: false,
      summary: 'Unknown rule type: totally_unknown',
      context: {},
    })
  })
})
