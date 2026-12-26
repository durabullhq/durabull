/**
 * What the alert monitor remembers about a queue between two polls, so that a rule can look back
 * over its whole window. Redis only offers totals that also go down (jobs are removed, retried and
 * cleaned), and BullMQ's per-minute metrics exist only if the customer turned them on.
 *
 * It is stored in the queue's cursor on every poll, so it is kept small: only minutes in which
 * something finished, in buckets that grow with age (one minute up to 20 minutes back, then at
 * most a tenth of their age).
 */
import type { CursorState, QueueSnapshot } from './alert-evaluator'
import {
  advanceSignals,
  restoreSignals,
  type SignalHistory,
  type SignalPlan,
  serializeSignals,
} from './alert-signals'

export const MINUTE_MS = 60_000
/** The longest window the rule form allows. */
export const MAX_WINDOW_MINUTES = 1440
/** Beyond this, a change since the last poll can no longer be said to have happened just now. */
const MAX_FRESH_SAMPLE_MS = 90_000
/** Work seen before and after a longer gap need not be the same work. */
const MIN_WORK_GAP_MS = 5 * MINUTE_MS
/** An older scan is not continued: reading again from the start of the window costs the same. */
const MAX_SCAN_AGE_MS = 15 * MINUTE_MS
const MAX_STORED_BUCKETS = 400

/** `minute` is the newest minute the bucket covers, in minutes since the epoch. */
export interface FinishedBucket {
  minute: number
  failed: number
  completed: number
}

export interface QueueHistory {
  /** From when on every failure the counters showed is in `buckets`. */
  failuresFrom: number
  /** From when on metrics counted the completions too. Only kept for failure rate rules. */
  completionsFrom: number | null
  /** Oldest first. */
  buckets: FinishedBucket[]
  /** BullMQ's lifetime counts, which removing jobs does not lower. Zero without metrics. */
  metricCounts: { failed: number; completed: number }
  /**
   * `since` is when a job last finished or work arrived. If that is not `known`, it is only when
   * we began to watch. Null if no stalled rule needs it.
   */
  work: 'idle' | { since: number; known: boolean } | null
  /** The stretch for which the queue's event stream was read completely. */
  scan: { from: number; to: number; trimmed: boolean } | null
  /** Only kept for the rules in `alert-signals.ts`. */
  signals?: SignalHistory
}

export interface HistoryPlan {
  /** Longest failure window of the queue's rules, 0 if there is none. */
  failureMinutes: number
  countCompletions: boolean
  trackWork: boolean
  signals?: SignalPlan
}

export interface EventScan {
  /** Paused or rate limited: nothing is supposed to finish. */
  held: boolean
  from: number
  /** The stream no longer reaches back to where the scan should have ended. */
  trimmed: boolean
  newestFinishAt: number | null
  /** False if the scan ended at the newest finished job, so older ones were not counted. */
  counted: boolean
  buckets: FinishedBucket[]
}

export const minuteOf = (time: number): number => Math.floor(time / MINUTE_MS)
const increase = (now: number, before: number): number => Math.max(0, now - before)

/** First minute that a window ending at `now` touches. */
export function firstMinuteOfWindow(now: number, windowMinutes: number): number {
  return minuteOf(now - windowMinutes * MINUTE_MS)
}

function addTo(buckets: FinishedBucket[], minute: number, failed: number, completed: number) {
  if (failed === 0 && completed === 0) return
  const same = buckets.find((bucket) => bucket.minute === minute)
  if (same) {
    same.failed += failed
    same.completed += completed
    return
  }
  buckets.push({ minute, failed, completed })
  buckets.sort((a, b) => a.minute - b.minute)
}

/** Powers of two, so that a bucket never has to be split when it grows. */
function bucketWidth(ageMinutes: number): number {
  let width = 1
  while (width * 2 <= ageMinutes / 10) width *= 2
  return width
}

function compact(buckets: FinishedBucket[], now: number, windowMinutes: number) {
  const first = firstMinuteOfWindow(now, windowMinutes)
  const nowMinute = minuteOf(now)
  const kept: FinishedBucket[] = []
  // Newest first: a bucket joins the next newer one while both fit the width of its age.
  for (const bucket of [...buckets].reverse()) {
    if (bucket.minute < first || (bucket.failed === 0 && bucket.completed === 0)) continue
    const newer = kept.at(-1)
    const width = newer ? bucketWidth(nowMinute - newer.minute) : 1
    if (newer && Math.floor(newer.minute / width) === Math.floor(bucket.minute / width)) {
      newer.failed += bucket.failed
      newer.completed += bucket.completed
    } else {
      kept.push({ ...bucket })
    }
  }
  return kept.reverse()
}

/** Adds one poll to the history. `cursor` holds the totals of the poll before. */
export function advanceHistory(options: {
  previous: QueueHistory | null
  cursor: CursorState | null
  snapshot: QueueSnapshot
  capturedAt: Date
  plan: HistoryPlan
  pollIntervalMs?: number
}): QueueHistory {
  const { cursor, snapshot, plan } = options
  const now = options.capturedAt.getTime()
  const elapsed = cursor ? now - cursor.lastCheckedAt.getTime() : null
  // The clock was set back. The cursor will not move until it has caught up, so neither do we.
  if (options.previous && elapsed !== null && elapsed < 0) return options.previous

  const before = elapsed !== null && elapsed >= 0 ? cursor : null
  const previous = before ? options.previous : null
  const metricCounts = {
    failed: snapshot.failedMetrics.count,
    completed: snapshot.completedMetrics.count,
  }

  // Both sources can only miss jobs, never invent them, so the larger one is nearer the truth.
  // A total that went down says nothing and counts as zero.
  let failed = 0
  let completed = 0
  if (before) {
    failed = increase(snapshot.jobCounts.failed, before.lastFailedCount)
    completed = increase(snapshot.jobCounts.completed, before.lastCompletedCount)
  }
  if (previous) {
    failed = Math.max(failed, increase(metricCounts.failed, previous.metricCounts.failed))
    completed = Math.max(
      completed,
      increase(metricCounts.completed, previous.metricCounts.completed)
    )
  }

  const watchedFrom = before ? before.lastCheckedAt.getTime() : now
  const windowStart = now - plan.failureMinutes * MINUTE_MS
  const hadMetrics = previous && previous.metricCounts.failed + previous.metricCounts.completed > 0
  let buckets: FinishedBucket[] = []
  if (plan.failureMinutes > 0) {
    buckets = (previous?.buckets ?? []).map((bucket) => ({
      ...bucket,
      completed: plan.countCompletions ? bucket.completed : 0,
    }))
    // After a gap in the monitoring nobody knows when these jobs finished. Dating them to the
    // start of the gap counts them only in windows that contain all of it.
    const at = elapsed !== null && elapsed > MAX_FRESH_SAMPLE_MS ? watchedFrom : now
    addTo(buckets, minuteOf(at), failed, plan.countCompletions ? completed : 0)
    buckets = compact(buckets, now, plan.failureMinutes)
  }

  const maxGapMs = Math.max(MIN_WORK_GAP_MS, 2.5 * (options.pollIntervalMs ?? 0))
  return {
    failuresFrom: Math.max(previous?.failuresFrom ?? watchedFrom, windowStart),
    completionsFrom: plan.countCompletions
      ? Math.max((hadMetrics && previous?.completionsFrom) || now, windowStart)
      : null,
    buckets,
    metricCounts,
    work: plan.trackWork
      ? advanceWork(
          previous?.work ?? null,
          snapshot,
          now,
          failed + completed > 0,
          (elapsed ?? 0) <= maxGapMs
        )
      : null,
    scan: previous?.scan && now - previous.scan.to <= MAX_SCAN_AGE_MS ? previous.scan : null,
    ...(plan.signals
      ? {
          signals: advanceSignals({
            previous: previous?.signals ?? null,
            previousAt: before?.lastCheckedAt.getTime() ?? null,
            plan: plan.signals,
            signals: snapshot.signals,
            finished: failed + completed > 0,
            now,
            maxGapMs,
          }),
        }
      : {}),
  }
}

function advanceWork(
  previous: QueueHistory['work'],
  snapshot: QueueSnapshot,
  now: number,
  finished: boolean,
  continuous: boolean
): QueueHistory['work'] {
  // Jobs of a paused queue are not among the waiting ones, and delayed jobs are not due.
  if (snapshot.jobCounts.waiting === 0 && snapshot.jobCounts.active === 0) return 'idle'
  if (finished) return { since: now, known: true }
  if (!continuous || previous === null) return { since: now, known: false }
  return previous === 'idle' ? { since: now, known: true } : previous
}

/** Puts what the event stream says in place of what the totals suggested. */
export function applyEventScan(
  history: QueueHistory,
  scan: EventScan,
  now: number,
  plan: HistoryPlan
): QueueHistory {
  let { work, buckets, failuresFrom } = history
  if (work !== null && work !== 'idle') {
    if (scan.held) work = { since: now, known: true }
    else if (scan.newestFinishAt !== null && scan.newestFinishAt > work.since) {
      work = { since: Math.min(scan.newestFinishAt, now), known: true }
    }
  }

  if (scan.counted && plan.failureMinutes > 0) {
    // Minutes the stream covers in full are replaced: a poll dates jobs up to a minute late, so
    // adding the two up would count them twice.
    const firstFull = Math.ceil(scan.from / MINUTE_MS)
    buckets = buckets.filter((bucket) => bucket.minute < firstFull).map((b) => ({ ...b }))
    for (const { minute, failed, completed } of scan.buckets) {
      if (minute >= firstFull) {
        addTo(buckets, minute, failed, plan.countCompletions ? completed : 0)
      }
    }
    buckets = compact(buckets, now, plan.failureMinutes)
    failuresFrom = Math.min(failuresFrom, scan.from)
  }

  // A continued scan extends the stretch already read, unless the stream lost its beginning.
  const from =
    !scan.trimmed && scan.counted && history.scan
      ? Math.min(history.scan.from, scan.from)
      : scan.from
  return {
    ...history,
    work,
    buckets,
    failuresFrom,
    scan: {
      from,
      to: now,
      trimmed: scan.trimmed || (scan.counted && history.scan?.trimmed === true),
    },
  }
}

export function countInWindow(
  history: QueueHistory,
  now: number,
  windowMinutes: number
): { failed: number; completed: number } {
  const first = firstMinuteOfWindow(now, windowMinutes)
  let failed = 0
  let completed = 0
  for (const bucket of history.buckets) {
    if (bucket.minute < first) continue
    failed += bucket.failed
    completed += bucket.completed
  }
  return { failed, completed }
}

/** Short keys and flat numbers: this travels to Postgres and back for every queue and poll. */
export function serializeHistory(history: QueueHistory): Record<string, unknown> {
  let last = 0
  const { work, scan, metricCounts } = history
  return {
    v: 1,
    f: history.failuresFrom,
    ...(history.completionsFrom === null ? {} : { c: history.completionsFrom }),
    ...(history.buckets.length === 0
      ? {}
      : {
          // Minutes since the bucket before, failures, completions.
          b: history.buckets.flatMap((bucket) => {
            const step = bucket.minute - last
            last = bucket.minute
            return [step, bucket.failed, bucket.completed]
          }),
        }),
    ...(metricCounts.failed || metricCounts.completed
      ? { m: [metricCounts.failed, metricCounts.completed] }
      : {}),
    ...(work === null ? {} : { w: work === 'idle' ? 0 : [work.since, work.known ? 1 : 0] }),
    ...(scan ? { s: [scan.from, scan.to, scan.trimmed ? 1 : 0] } : {}),
    ...(history.signals ? { q: serializeSignals(history.signals) } : {}),
  }
}

function numbers(value: unknown, length?: number): number[] | null {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length)) return null
  return value.every((item) => typeof item === 'number' && Number.isFinite(item)) ? value : null
}

/** Null for rows without a history, or with one this release cannot read: watching starts anew. */
export function restoreHistory(value: unknown): QueueHistory | null {
  if (typeof value !== 'object' || value === null) return null
  const source = value as Record<string, unknown>
  if (source.v !== 1 || typeof source.f !== 'number') return null
  const flat = numbers(source.b ?? [])
  if (!flat || flat.length % 3 !== 0 || flat.length > MAX_STORED_BUCKETS * 3) return null

  const buckets: FinishedBucket[] = []
  let minute = 0
  for (let index = 0; index < flat.length; index += 3) {
    minute += flat[index] ?? 0
    buckets.push({ minute, failed: flat[index + 1] ?? 0, completed: flat[index + 2] ?? 0 })
  }
  const metrics = numbers(source.m, 2)
  const work = numbers(source.w, 2)
  const scan = numbers(source.s, 3)
  const signals = restoreSignals(source.q)
  return {
    failuresFrom: source.f,
    completionsFrom: typeof source.c === 'number' ? source.c : null,
    buckets,
    metricCounts: { failed: metrics?.[0] ?? 0, completed: metrics?.[1] ?? 0 },
    work: source.w === 0 ? 'idle' : work ? { since: work[0] ?? 0, known: work[1] === 1 } : null,
    scan: scan ? { from: scan[0] ?? 0, to: scan[1] ?? 0, trimmed: scan[2] === 1 } : null,
    ...(signals ? { signals } : {}),
  }
}
