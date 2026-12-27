import type {
  QueueHistoryPoint,
  QueueHistoryResponse,
} from '@/components/analytics/queue-history-types'

const MINUTE_MS = 60_000
const DAY_MINUTES = 1_440

/** A calm nightly rhythm; `level` shifts it, so that an earlier week is visibly different. */
function point(timestamp: number, level: number): QueueHistoryPoint {
  const day = Math.sin((timestamp / (DAY_MINUTES * MINUTE_MS)) * 2 * Math.PI)
  const ripple = Math.sin(timestamp / (37 * MINUTE_MS))
  const added = level * (60 + 30 * day + 6 * ripple)
  return {
    capturedAt: new Date(timestamp).toISOString(),
    sampleCount: 1,
    waiting: Math.round(level * (220 + 160 * day + 40 * ripple)),
    delayed: 18,
    active: Math.round(24 + 8 * day),
    failed: Math.round(level * 40),
    oldestWaitingSeconds: Math.round(level * (95 + 60 * day + 20 * ripple)),
    addedPerMinute: Math.round(added * 10) / 10,
    completedPerMinute: Math.round(added * 9.7) / 10,
    failedPerMinute: Math.round(added * 0.2) / 10,
  }
}

export function queueHistoryFixture({
  windowMinutes = DAY_MINUTES,
  compare = false,
  empty = false,
}: {
  windowMinutes?: number
  compare?: boolean
  empty?: boolean
} = {}): QueueHistoryResponse {
  const bucketMinutes = Math.max(compare ? 60 : 5, Math.ceil(windowMinutes / 300 / 60) * 60)
  const bucketMs = (windowMinutes <= DAY_MINUTES && !compare ? 5 : bucketMinutes) * MINUTE_MS
  const end = Math.floor(Date.now() / bucketMs) * bucketMs
  const buckets = Math.floor((windowMinutes * MINUTE_MS) / bucketMs)
  const offsetDays = windowMinutes > 7 * DAY_MINUTES ? 14 : 7
  const requiredDays = Math.ceil(windowMinutes / DAY_MINUTES) + offsetDays
  const seriesAt = (level: number, offsetMs: number) =>
    Array.from({ length: buckets }, (_, index) =>
      point(end - (buckets - 1 - index) * bucketMs - offsetMs, level)
    )
  return {
    collectionEnabled: true,
    sampleIntervalMinutes: 5,
    latestSampleAt: empty ? null : new Date(Date.now() - 4 * MINUTE_MS).toISOString(),
    coverage: {
      limit: 2_000,
      queueCount: empty ? 0 : 12,
      sampledQueues: empty ? 0 : 12,
      sampledThrough: null,
      readable: true,
      included: true,
    },
    range: {
      from: new Date(end - (buckets - 1) * bucketMs).toISOString(),
      to: new Date(end).toISOString(),
      bucketMinutes: bucketMs / MINUTE_MS,
      totalBuckets: buckets,
      sampledBuckets: empty ? 0 : buckets,
    },
    completed: { status: 'available', reason: null },
    failed: { status: 'available', reason: null },
    uncountedQueues: 0,
    series: empty ? [] : seriesAt(1, 0),
    previous:
      requiredDays > 30
        ? { available: false, reason: 'range', offsetDays, requiredDays }
        : {
            available: true,
            offsetDays,
            series: compare ? seriesAt(0.8, offsetDays * DAY_MINUTES * MINUTE_MS) : null,
          },
    planHistoryDays: null,
    retentionDays: 30,
    rangeClamped: false,
  }
}
