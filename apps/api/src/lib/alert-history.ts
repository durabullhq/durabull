/**
 * What the alert monitor remembers about a queue between two polls, so that a rule can look back
 * over its whole window. Redis only offers totals that also go down (jobs are removed, retried and
 * cleaned), and BullMQ's per-minute metrics exist only if the customer turned them on.
 *
 * It is stored in the queue's cursor on every poll, so it is kept small: only polls in which
 * something finished, in buckets that grow with age (one poll or minute up to 20 minutes back, then
 * at most a tenth of their age).
 */
import { createHash } from 'node:crypto'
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
/** Beyond this, or one and a half poll intervals, nobody knows when in between a job finished. */
const MIN_GAP_MS = 90_000
/** Work seen before and after a longer gap need not be the same work. */
const MIN_WORK_GAP_MS = 5 * MINUTE_MS
/** An older scan is not continued: reading again from the start of the window costs the same. */
const MAX_SCAN_AGE_MS = 15 * MINUTE_MS
/**
 * Polls are never exactly a minute apart. What belongs to a window is decided at half a minute, so
 * that a window of W minutes always takes W polls and not sometimes one more.
 */
const HALF_MINUTE_MS = MINUTE_MS / 2
/** With polls less than a minute apart, buckets start at 1/16 minute, so short windows are exact. */
const FINEST_WIDTH = 1 / 16
const MAX_STORED_BUCKETS = 400

/** Jobs that finished in about the minute (or longer, for old buckets) up to `at`, in ms. */
export interface FinishedBucket {
  at: number
  failed: number
  completed: number
}

export type Finished = Pick<FinishedBucket, 'failed' | 'completed'>

export interface QueueHistory {
  /** From when on every failure the counters showed is in `buckets` or `gap`. */
  failuresFrom: number
  /** From when on metrics counted the completions too. Only kept for failure rate rules. */
  completionsFrom: number | null
  /** Oldest first. */
  buckets: FinishedBucket[]
  /**
   * Jobs that finished while nobody looked, at an unknown time in between. `lossy` if there were
   * also failures that nobody can count, because the queue keeps only its last few failed jobs.
   */
  gap: { from: number; to: number; failed: number; completed: number; lossy: boolean } | null
  /** BullMQ's lifetime counts, which removing jobs does not lower. Zero without metrics. */
  metricCounts: { failed: number; completed: number }
  /** When the newest failed job seen so far finished, by the worker's clock. Null if unknown. */
  newestFailure: number | null
  /**
   * `since` is when a job last finished or work arrived. If that is not `known`, it is only when
   * we began to watch. `held` if the queue was paused or rate limited when last asked. Null if no
   * stalled rule needs it.
   */
  work: 'idle' | { since: number; known: boolean; held?: boolean } | null
  /**
   * The stretch for which the queue's event stream was read completely, by the poll at `to`. Its
   * totals were read at `until`, and later events are left to the next poll.
   */
  scan: {
    from: number
    to: number
    until: number
    /** The same moment in the clock of Redis, where the next scan reads on. */
    readTo?: number
    trimmed: boolean
    empty: boolean
    /** Jobs in `buckets` that finished after `until`, so the next scan will find them again. */
    ahead?: Finished
    /** Jobs that may be missing in `buckets`, such as those that finished after `until`. */
    open?: Finished
  } | null
  /** Failures counted from the newest failed jobs before the totals had them. */
  failedAhead?: number
  /** Tells apart the Redis servers and prefixes a connection has pointed to. */
  source?: string
  /** Only kept for the rules in `alert-signals.ts`. */
  signals?: SignalHistory
  /** Only set if the queue is not polled once a minute. */
  pollIntervalMs?: number
}

/** By how much a job may be outside a window and still count, or inside and not. */
const toleranceOf = (history: Pick<QueueHistory, 'pollIntervalMs'>): number =>
  Math.min(HALF_MINUTE_MS, (history.pollIntervalMs ?? MINUTE_MS) / 2)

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
  /** Events after this are not in `buckets`. */
  until: number
  /** The same moment in the clock of Redis, where the next scan reads on. */
  readTo?: number
  /** The stream no longer reaches back to where the scan should have ended. */
  trimmed: boolean
  /** The queue keeps no events at all. */
  empty: boolean
  newestFinishAt: number | null
  /** False if the scan ended at the newest finished job, so older ones were not counted. */
  counted: boolean
  buckets: FinishedBucket[]
  /** It read on from where the scan before had ended. */
  continued: boolean
  /** How many of the jobs in `buckets` finished up to the oldest of `scanBoundaries` in reach. */
  early: Finished & { until: number }
  /** Jobs that finished after `until`, while the queue was read. */
  late: Finished
}

/** Polls further apart than this left a gap. */
export const longestPoll = (pollIntervalMs = MINUTE_MS): number =>
  Math.max(MIN_GAP_MS, 1.5 * pollIntervalMs)

const increase = (now: number, before: number): number => Math.max(0, now - before)
const NONE: Finished = { failed: 0, completed: 0 }
/** Combines the two counts of each argument in the same way. */
const each = (combine: (...counts: number[]) => number, ...items: Finished[]): Finished => ({
  failed: combine(...items.map((item) => item.failed)),
  completed: combine(...items.map((item) => item.completed)),
})
const sum = (...counts: number[]) => counts.reduce((total, count) => total + count, 0)
const unlessNone = (count: Finished) => (count.failed + count.completed > 0 ? count : undefined)
/** Buckets are stored to the second. */
export const toSecond = (time: number): number => Math.floor(time / 1_000) * 1_000

function addTo(buckets: FinishedBucket[], at: number, failed: number, completed: number) {
  if (failed === 0 && completed === 0) return
  const same = buckets.find((bucket) => bucket.at === at)
  if (same) {
    same.failed += failed
    same.completed += completed
    return
  }
  buckets.push({ at, failed, completed })
  buckets.sort((a, b) => a.at - b.at)
}

/** Minutes, in powers of two, so that a bucket never has to be split when it grows. */
function bucketWidth(ageMs: number, finest: number): number {
  let width = finest
  while (width * 2 <= ageMs / MINUTE_MS / 10) width *= 2
  return width
}

function compact(
  buckets: FinishedBucket[],
  now: number,
  windowMinutes: number,
  pollIntervalMs?: number,
  /** Buckets before and after this stay apart, because the next scan replaces only the later ones. */
  boundary = 0
) {
  const finest = pollIntervalMs && pollIntervalMs < MINUTE_MS ? FINEST_WIDTH : 1
  const kept: FinishedBucket[] = []
  // Newest first: a bucket joins the next newer one while both fit the width of its age.
  for (const bucket of [...buckets].reverse()) {
    if (bucket.at <= now - windowMinutes * MINUTE_MS) continue
    if (bucket.failed === 0 && bucket.completed === 0) continue
    const newer = kept.at(-1)
    const width = newer ? bucketWidth(now - newer.at, finest) : finest
    const slot = (at: number) => Math.floor(at / (width * MINUTE_MS))
    // Two polls a minute apart can fall into the same minute of the clock. They stay apart.
    const near = newer && (finest < 1 || width > 1 || newer.at - bucket.at < HALF_MINUTE_MS)
    const joins = bucket.at > boundary || (newer?.at ?? 0) <= boundary
    if (newer && near && joins && slot(newer.at) === slot(bucket.at)) {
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
  source?: string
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

  // Every source can only miss jobs, never invent them, so the largest is nearest the truth.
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
  const recent = previous ? (snapshot.newFailures?.count ?? 0) : 0
  // All failed jobs the queue kept are new. If it keeps only a few (`removeOnFail: { count }`),
  // some of the new ones may be gone again, unless metrics counted as many.
  const lossy =
    recent > 0 &&
    recent >= snapshot.jobCounts.failed &&
    increase(metricCounts.failed, previous?.metricCounts.failed ?? 0) < recent
  // The newest jobs are read a moment after the totals. What failed in between comes twice.
  const counted = Math.max(0, failed - (previous?.failedAhead ?? 0))
  failed = Math.max(counted, recent)
  const failedAhead = failed - counted
  const finished = failed + completed > 0

  const watchedFrom = before ? before.lastCheckedAt.getTime() : now
  // Without a newest failure to compare with, a full list of failed jobs hides new ones.
  const isFirstLook =
    snapshot.newFailures !== undefined && (previous?.newestFailure ?? null) === null
  const windowStart = now - plan.failureMinutes * MINUTE_MS
  const pollIntervalMs = options.pollIntervalMs ?? 0
  const inGap = (elapsed ?? 0) > longestPoll(pollIntervalMs)
  const scan = previous?.scan ?? null
  const ownInterval = pollIntervalMs > 0 && pollIntervalMs !== MINUTE_MS ? { pollIntervalMs } : {}
  const hadMetrics = previous && previous.metricCounts.failed + previous.metricCounts.completed > 0
  let buckets: FinishedBucket[] = []
  let gap: QueueHistory['gap'] = null
  if (plan.failureMinutes > 0) {
    if (!plan.countCompletions) completed = 0
    buckets = (previous?.buckets ?? []).map((bucket) => ({
      ...bucket,
      completed: plan.countCompletions ? bucket.completed : 0,
    }))
    gap = previous?.gap && previous.gap.to > windowStart ? previous.gap : null
    if (lossy || (inGap && finished)) {
      // The totals of the last poll were read before it was over.
      const unseenFrom = scan?.to === watchedFrom ? scan.until : watchedFrom
      // One stretch is enough: joining two can only leave more undecided, not decide wrongly.
      gap = {
        from: Math.min(gap?.from ?? unseenFrom, unseenFrom),
        to: now,
        failed: (gap?.failed ?? 0) + (inGap ? failed : 0),
        completed: (gap?.completed ?? 0) + (inGap ? completed : 0),
        lossy: lossy || gap?.lossy === true,
      }
    }
    if (!inGap) addTo(buckets, toSecond(now), failed, completed)
    buckets = compact(buckets, now, plan.failureMinutes, ownInterval.pollIntervalMs, scan?.to)
  }

  const maxGapMs = Math.max(MIN_WORK_GAP_MS, 2.5 * (options.pollIntervalMs ?? 0))
  return {
    failuresFrom: isFirstLook ? now : Math.max(previous?.failuresFrom ?? watchedFrom, windowStart),
    completionsFrom: plan.countCompletions
      ? Math.max((hadMetrics && previous?.completionsFrom) || now, windowStart)
      : null,
    buckets,
    gap,
    metricCounts,
    newestFailure: snapshot.newFailures?.newest ?? previous?.newestFailure ?? null,
    work: plan.trackWork
      ? advanceWork(
          previous?.work ?? null,
          snapshot,
          now,
          finished,
          !inGap,
          (elapsed ?? 0) <= maxGapMs
        )
      : null,
    // As long as it left something open, only reading on can settle that.
    scan:
      scan &&
      (now - scan.to <= MAX_SCAN_AGE_MS || (scan.open !== undefined && scan.to > windowStart))
        ? scan
        : null,
    ...(failedAhead > 0 ? { failedAhead } : {}),
    ...(options.source ? { source: options.source } : {}),
    ...(plan.signals
      ? {
          signals: advanceSignals({
            previous: previous?.signals ?? null,
            previousAt: before?.lastCheckedAt.getTime() ?? null,
            plan: plan.signals,
            signals: snapshot.signals,
            finished,
            now,
            maxGapMs,
          }),
        }
      : {}),
    ...ownInterval,
  }
}

function advanceWork(
  previous: QueueHistory['work'],
  snapshot: QueueSnapshot,
  now: number,
  finished: boolean,
  /** Whatever happened since the last poll happened just now. */
  recent: boolean,
  continuous: boolean
): QueueHistory['work'] {
  // Jobs of a paused queue are not among the waiting ones, and delayed jobs are not due.
  if (snapshot.jobCounts.waiting === 0 && snapshot.jobCounts.active === 0) return 'idle'
  if (finished) return { since: now, known: recent }
  if (!continuous || previous === null) return { since: now, known: false }
  return previous === 'idle' ? { since: now, known: recent } : previous
}

/** Buckets are stored to the second, which had begun when the poll was. */
const endOf = (bucket: FinishedBucket) => bucket.at + 1_000

/**
 * Where polls ended that a scan from `from` replaces, oldest first. Of the oldest one that it
 * reaches, the scan tells how many jobs it found. A continued scan begins with the last scan's poll.
 */
export function scanBoundaries(history: QueueHistory, from: number, continued: boolean): number[] {
  const first = continued && history.scan ? [history.scan.to] : []
  const ends = history.buckets.map(endOf).filter((end) => end > (first[0] ?? from) + 1_000)
  return [...first, ...ends]
}

/** Puts what the event stream says in place of what the totals suggested. */
export function applyEventScan(
  history: QueueHistory,
  scan: EventScan,
  now: number,
  plan: HistoryPlan
): QueueHistory {
  let { work, buckets, gap, failuresFrom } = history
  if (work !== null && work !== 'idle') {
    if (scan.held) work = { since: now, known: true, held: true }
    else if (work.held) {
      // It has resumed since the last poll, and gets its full time from here.
      work = { since: now, known: true }
    } else if (scan.newestFinishAt !== null && scan.newestFinishAt > work.since) {
      work = { since: Math.min(scan.newestFinishAt, now), known: true }
    }
  }

  // The totals were read a little after `until`. If the scan does not count, they are all there is,
  // and the next one must not add what it finds up to now.
  let ahead: Finished = {
    failed: Number.MAX_SAFE_INTEGER,
    completed: Number.MAX_SAFE_INTEGER,
  }
  let open = NONE
  if (scan.counted && plan.failureMinutes > 0) {
    // Polls that the stream covers are replaced: adding the two up would count jobs twice.
    const last = scan.continued && !scan.trimmed ? history.scan : null
    // The time of the last scan's own poll is known exactly, as it is among the boundaries.
    const lastEnd = scan.continued && history.scan ? history.scan.to : 0
    const exactEnd = (bucket: FinishedBucket) =>
      bucket.at === toSecond(lastEnd) ? lastEnd : endOf(bucket)
    const isCovered = (bucket: FinishedBucket) =>
      last ? bucket.at > last.to : exactEnd(bucket) > scan.from
    const replaced = buckets.filter(isCovered)
    buckets = buckets.filter((bucket) => !isCovered(bucket)).map((bucket) => ({ ...bucket }))
    const found = scan.buckets.map((bucket) => ({ ...bucket })).sort((a, b) => a.at - b.at)
    const events = each(sum, NONE, ...found)
    const start = last ? last.from : scan.from
    if (gap && gap.to > start) {
      const dated = countUntil(scan.buckets, gap.to)
      gap = gap.from >= start ? null : { ...gap, to: start, ...each(increase, gap, dated) }
    }
    if (scan.trimmed && history.scan?.open?.failed) {
      // What the last scan had left open is no longer in the stream.
      gap = {
        from: Math.min(gap?.from ?? history.scan.until, history.scan.until),
        to: Math.max(gap?.to ?? history.scan.to, history.scan.to),
        failed: gap?.failed ?? 0,
        completed: gap?.completed ?? 0,
        lossy: true,
      }
    }

    // What the totals have beyond the events is kept: some jobs may have left no event.
    open = scan.late
    if (last) {
      const early = scan.early.until === last.to ? scan.early : NONE
      const again = each(Math.min, early, last.ahead ?? NONE)
      const left = { ...again }
      for (const bucket of found) {
        for (const kind of ['failed', 'completed'] as const) {
          const taken = Math.min(bucket[kind], left[kind])
          bucket[kind] -= taken
          left[kind] -= taken
        }
      }
      const extra = each(increase, each(sum, NONE, ...replaced), each(increase, events, again))
      addTo(buckets, toSecond(now), extra.failed, extra.completed)
      ahead = extra
    } else {
      const oldest = replaced[0]
      const early = oldest && scan.early.until === exactEnd(oldest) ? scan.early : NONE
      const extra = oldest ? each(increase, oldest, early) : NONE
      // Only this poll's own jobs can have finished after its scan ended.
      ahead = oldest?.at === toSecond(now) ? each(Math.min, extra, scan.late) : NONE
      addTo(buckets, toSecond(now), ahead.failed, ahead.completed)
      if (oldest) {
        // It may have begun before the scan did. Then that is where the rest belongs, probably.
        const rest = each(increase, extra, ahead)
        const inside = oldest.at - longestPoll(history.pollIntervalMs) >= scan.from
        addTo(buckets, inside ? oldest.at : toSecond(scan.from), rest.failed, rest.completed)
        if (!inside) open = each(sum, open, rest)
      }
    }
    for (const bucket of found) addTo(buckets, bucket.at, bucket.failed, bucket.completed)
    if (!plan.countCompletions) for (const bucket of buckets) bucket.completed = 0
    buckets = compact(buckets, now, plan.failureMinutes, history.pollIntervalMs, now)
    failuresFrom = Math.min(failuresFrom, scan.from)
  }

  // A continued scan extends the stretch already read, unless the stream lost its beginning.
  const from =
    !scan.trimmed && scan.counted && history.scan
      ? Math.min(history.scan.from, scan.from)
      : scan.from
  const counts = plan.failureMinutes > 0
  return {
    ...history,
    work,
    buckets,
    gap,
    failuresFrom,
    scan: {
      from,
      to: now,
      until: scan.until,
      ...(scan.readTo === undefined ? {} : { readTo: scan.readTo }),
      trimmed: scan.trimmed || (scan.counted && history.scan?.trimmed === true),
      empty: scan.empty,
      ...(counts && unlessNone(ahead) ? { ahead } : {}),
      ...(counts && unlessNone(open) ? { open } : {}),
    },
  }
}

function countUntil(buckets: FinishedBucket[], time: number) {
  let failed = 0
  let completed = 0
  for (const bucket of buckets) {
    if (bucket.at > time) continue
    failed += bucket.failed
    completed += bucket.completed
  }
  return { failed, completed }
}

/**
 * Jobs that certainly finished in the window. `failedAtMost` and `completedAtMost` add those that
 * may have, which are infinitely many if some cannot be counted.
 */
export function countInWindow(
  history: QueueHistory,
  now: number,
  windowMinutes: number
): Finished & { failedAtMost: number; completedAtMost: number } {
  const start = now - windowMinutes * MINUTE_MS
  const tolerance = toleranceOf(history)
  let failed = 0
  let completed = 0
  for (const bucket of history.buckets) {
    if (bucket.at <= start + tolerance) continue
    failed += bucket.failed
    completed += bucket.completed
  }
  const { gap, scan } = history
  const inside = scan?.open && scan.to > start + tolerance ? scan.open : NONE
  let failedAtMost = inside.failed
  let completedAtMost = inside.completed
  if (gap && gap.to > start + tolerance) {
    if (gap.from >= start - tolerance) {
      failed += gap.failed
      completed += gap.completed
    } else {
      failedAtMost += gap.failed
      completedAtMost += gap.completed
    }
    if (gap.lossy) failedAtMost = Number.POSITIVE_INFINITY
  }
  return {
    failed,
    completed,
    failedAtMost: failed + failedAtMost,
    completedAtMost: completed + completedAtMost,
  }
}

/** Short keys and flat numbers: this travels to Postgres and back for every queue and poll. */
export function serializeHistory(history: QueueHistory): Record<string, unknown> {
  let last = 0
  const { work, scan, gap, metricCounts } = history
  return {
    v: 2,
    f: history.failuresFrom,
    ...(history.completionsFrom === null ? {} : { c: history.completionsFrom }),
    ...(history.buckets.length === 0
      ? {}
      : {
          // Seconds since the bucket before, failures, completions.
          b: history.buckets.flatMap((bucket) => {
            const second = bucket.at / 1_000
            const step = second - last
            last = second
            return [step, bucket.failed, bucket.completed]
          }),
        }),
    ...(gap ? { g: [gap.from, gap.to, gap.failed, gap.completed, gap.lossy ? 1 : 0] } : {}),
    ...(metricCounts.failed || metricCounts.completed
      ? { m: [metricCounts.failed, metricCounts.completed] }
      : {}),
    ...(history.newestFailure === null ? {} : { n: history.newestFailure }),
    ...(work === null
      ? {}
      : { w: work === 'idle' ? 0 : [work.since, (work.known ? 1 : 0) + (work.held ? 2 : 0)] }),
    ...(scan
      ? {
          s: [
            scan.from,
            scan.to,
            scan.until,
            (scan.trimmed ? 1 : 0) + (scan.empty ? 2 : 0),
            ...(scan.ahead || scan.open
              ? [scan.ahead ?? NONE, scan.open ?? NONE].flatMap((n) => [n.failed, n.completed])
              : []),
          ],
        }
      : {}),
    ...(scan?.readTo ? { r: scan.readTo } : {}),
    ...(history.failedAhead ? { a: history.failedAhead } : {}),
    ...(history.source ? { h: history.source } : {}),
    ...(history.signals ? { q: serializeSignals(history.signals) } : {}),
    ...(history.pollIntervalMs ? { p: history.pollIntervalMs } : {}),
  }
}

function numbers(value: unknown, length?: number): number[] | null {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length)) return null
  return value.every((item) => typeof item === 'number' && Number.isFinite(item)) ? value : null
}

/** Null for rows without a history, or with one this release cannot read: watching starts anew. */
export function restoreHistory(value: unknown): QueueHistory | null {
  if (typeof value !== 'object' || value === null) return null
  const stored = value as Record<string, unknown>
  if (stored.v !== 2 || typeof stored.f !== 'number') return null
  const flat = numbers(stored.b ?? [])
  if (!flat || flat.length % 3 !== 0 || flat.length > MAX_STORED_BUCKETS * 3) return null

  const buckets: FinishedBucket[] = []
  let second = 0
  for (let index = 0; index < flat.length; index += 3) {
    second += flat[index] ?? 0
    buckets.push({
      at: second * 1_000,
      failed: flat[index + 1] ?? 0,
      completed: flat[index + 2] ?? 0,
    })
  }
  const [gapFrom = 0, gapTo = 0, gapFailed = 0, gapCompleted = 0, lossy = 0] =
    numbers(stored.g, 5) ?? []
  const metrics = numbers(stored.m, 2)
  const work = numbers(stored.w, 2)
  const [scanFrom = 0, scanTo = 0, until = 0, flags = 0, ...more] = numbers(stored.s) ?? []
  const ahead = unlessNone({ failed: more[0] ?? 0, completed: more[1] ?? 0 })
  const open = unlessNone({ failed: more[2] ?? 0, completed: more[3] ?? 0 })
  const signals = restoreSignals(stored.q)
  return {
    failuresFrom: stored.f,
    completionsFrom: typeof stored.c === 'number' ? stored.c : null,
    buckets,
    gap: gapTo
      ? {
          from: gapFrom,
          to: gapTo,
          failed: gapFailed,
          completed: gapCompleted,
          lossy: lossy === 1,
        }
      : null,
    metricCounts: { failed: metrics?.[0] ?? 0, completed: metrics?.[1] ?? 0 },
    newestFailure: typeof stored.n === 'number' ? stored.n : null,
    work:
      stored.w === 0
        ? 'idle'
        : work
          ? {
              since: work[0] ?? 0,
              known: ((work[1] ?? 0) & 1) !== 0,
              ...((work[1] ?? 0) & 2 ? { held: true } : {}),
            }
          : null,
    scan: scanTo
      ? {
          from: scanFrom,
          to: scanTo,
          until,
          ...(typeof stored.r === 'number' ? { readTo: stored.r } : {}),
          trimmed: (flags & 1) !== 0,
          empty: (flags & 2) !== 0,
          ...(ahead ? { ahead } : {}),
          ...(open ? { open } : {}),
        }
      : null,
    ...(typeof stored.a === 'number' && stored.a > 0 ? { failedAhead: stored.a } : {}),
    ...(typeof stored.h === 'string' ? { source: stored.h } : {}),
    ...(signals ? { signals } : {}),
    ...(typeof stored.p === 'number' && stored.p > 0 ? { pollIntervalMs: stored.p } : {}),
  }
}

/** When the event stream was last read for a stored history, 0 if never or long ago. */
export function lastScanAt(stored: unknown): number {
  const scan = (stored as { s?: unknown } | null | undefined)?.s
  return Array.isArray(scan) && typeof scan[1] === 'number' ? scan[1] : 0
}

/** What ioredis also takes from the query of a URL to choose the data. */
const SOURCE_PARAMETERS = ['host', 'port', 'path', 'db', 'keyPrefix']

/**
 * Identifies a connection's Redis and prefix, so that totals are never compared with those of
 * another one. Login data is left out: a new user or password does not make it another Redis.
 */
export function historySource(connection: { url: string; prefix: string }): string {
  let address = ''
  try {
    const { host, pathname, searchParams } = new URL(connection.url)
    const chosen = [...searchParams].filter(([name]) => SOURCE_PARAMETERS.includes(name))
    address = `${host}${pathname}${chosen.length > 0 ? JSON.stringify(chosen) : ''}`
  } catch {
    // The prefix has to do.
  }
  return createHash('sha256').update(`${address} ${connection.prefix}`).digest('hex').slice(0, 8)
}
