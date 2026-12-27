import type { Redis } from 'ioredis'
import { countMetrics, type MetricSeries } from './alert-evaluator'
import { describeRefusal } from './alert-queue-sample'

/** What the suggested alerts are built from. Null is "not known", never zero or "no". */
export interface SuggestionFacts {
  hasSchedules: boolean | null
  /** The most jobs waiting in one queue, counted like the Backlog rule counts them. */
  mostWaiting: number | null
  /** The most jobs of one queue that failed within the last hour. */
  mostFailuresLastHour: number | null
  /** The most that failed in one queue within ten minutes of that hour: failures come in bursts. */
  mostFailuresTenMinutes: number | null
  /** The number for the hour was projected from less than an hour, see `failuresOf`. */
  failuresEstimated: boolean
  /** Some queue has only failures that say nothing about what is normal, see `isEnough`. */
  failuresUnclear: boolean
  /** For users to read: the permission that is missing to know more. */
  problem: string | null
}

export const UNKNOWN_FACTS: SuggestionFacts = {
  hasSchedules: null,
  mostWaiting: null,
  mostFailuresLastHour: null,
  mostFailuresTenMinutes: null,
  failuresEstimated: false,
  failuresUnclear: false,
  problem: null,
}

const MINUTE_MS = 60_000
const HOUR_MINUTES = 60
const BUCKET_MINUTES = 5
const BUCKETS = HOUR_MINUTES / BUCKET_MINUTES
/** Fewer in an hour never raise the limit of the suggested rule, however they are spread. */
const MANY = 10

type Reply = [error: Error | null, value: unknown]
interface Failures {
  hour: number
  tenMinutes: number
  estimated: boolean
  unclear: boolean
}

/** Whether that many failures over that time say how many are normal. */
const isEnough = (count: number, minutes: number) => minutes >= (count >= MANY ? 1 / 3 : 1)

/** The most failures of ten minutes in a row, from the counts per minute. */
function busiestTenMinutes(perMinute: number[]): number {
  let most = 0
  for (let start = 0; start < perMinute.length; start += 1) {
    most = Math.max(
      most,
      perMinute.slice(start, start + 10).reduce((sum, count) => sum + count, 0)
    )
  }
  return most
}

/** What BullMQ metrics say about the last hour, or since they are collected. */
function fromMetrics(now: number, series: MetricSeries) {
  const total = countMetrics(series, now, HOUR_MINUTES)
  const current = Math.max(0, series.count - (series.prevCount ?? series.count))
  const points = series.dataPoints
  const prevTS = series.prevTS ?? 0
  const minutesAgo = Math.floor(now / MINUTE_MS) - Math.floor(prevTS / MINUTE_MS)
  const inHour = [current, ...points].slice(0, Math.max(0, HOUR_MINUTES + 1 - minutesAgo))
  // The oldest minute is left out of the pace: nobody knows when in it the counting began.
  const from =
    points.length === 0
      ? prevTS
      : (Math.floor(prevTS / MINUTE_MS) - (points.length - 1)) * MINUTE_MS
  const count = points.slice(0, -1).reduce((sum, value) => sum + value, current)
  return {
    ...total,
    tenMinutes: busiestTenMinutes(inHour),
    count,
    minutes: (now - from) / MINUTE_MS,
  }
}

/**
 * Queues often keep only their last failed jobs, or none. BullMQ metrics know the others, from the
 * moment they are collected. Whatever covers less than the hour is projected from the time it does
 * cover, unless that is too short, or a burst at its start or end, of which
 * only a part can be seen.
 */
function failuresOf(
  now: number,
  kept: { hour: number; oldestAt: number; newestAt: number },
  series: MetricSeries,
  spread: Spread | undefined
): Failures {
  const metrics = fromMetrics(now, series)
  const seen = {
    hour: Math.max(kept.hour, metrics.atMost),
    tenMinutes: Math.max(spread?.tenMinutes ?? kept.hour, metrics.tenMinutes),
  }
  const exact = { ...seen, estimated: false, unclear: false }
  if (seen.hour === 0) return exact
  // Metrics with far fewer failures than the list are not collected by every worker.
  const areComplete = metrics.active && metrics.atMost >= 0.9 * kept.hour
  if (areComplete && metrics.covered) return exact

  const spanMinutes = (now - kept.oldestAt) / MINUTE_MS
  // Metrics that saw more than the list prove that jobs are missing from it.
  if (kept.hour > 0 && spanMinutes >= HOUR_MINUTES && metrics.atMost <= kept.hour) return exact

  const project = (count: number, minutes: number): Failures => ({
    hour: Math.max(seen.hour, Math.round((count * HOUR_MINUTES) / minutes)),
    tenMinutes: seen.tenMinutes,
    estimated: true,
    unclear: false,
  })
  if (areComplete && isEnough(metrics.count, metrics.minutes)) {
    return project(metrics.count, metrics.minutes)
  }
  const listMinutes = (kept.newestAt - kept.oldestAt) / MINUTE_MS
  const isCutBurst =
    kept.hour >= MANY && (listMinutes < 1 / 3 || (spread?.atOneEnd ?? 0) > 0.4 * kept.hour)
  if (
    kept.hour > 0 &&
    metrics.atMost <= kept.hour &&
    !isCutBurst &&
    isEnough(kept.hour, spanMinutes)
  ) {
    return project(kept.hour, spanMinutes)
  }
  return { ...seen, estimated: false, unclear: true }
}

const COMMANDS_PER_QUEUE = 10
const scoreOf = ([, value]: Reply) => Number((value as string[] | null)?.[1] ?? 0)

/**
 * One pipeline of ten small commands per queue, no key scan, and a second one with fourteen counts
 * for each queue where enough jobs failed to matter. The longest reply is an hour of metrics, one
 * number per minute. The caller bounds the list of queues.
 */
export async function readSuggestionFacts(
  redis: Pick<Redis, 'pipeline'>,
  prefix: string,
  queueNames: string[],
  now = Date.now()
): Promise<SuggestionFacts> {
  const pipeline = redis.pipeline()
  for (const name of queueNames) {
    const key = `${prefix}:${name}:`
    pipeline.zcard(`${key}repeat`)
    pipeline.hexists(`${key}meta`, 'paused')
    pipeline.llen(`${key}wait`)
    pipeline.zcard(`${key}prioritized`)
    // Overdue: BullMQ keeps 12 bits of the score to order jobs of the same millisecond.
    pipeline.zcount(`${key}delayed`, '-inf', `(${(now + 1) * 0x1000}`)
    pipeline.zcount(`${key}failed`, now - HOUR_MINUTES * MINUTE_MS, '+inf')
    pipeline.zrange(`${key}failed`, 0, 0, 'WITHSCORES')
    pipeline.zrange(`${key}failed`, -1, -1, 'WITHSCORES')
    pipeline.hmget(`${key}metrics:failed`, 'count', 'prevTS', 'prevCount')
    pipeline.lrange(`${key}metrics:failed:data`, 0, HOUR_MINUTES)
  }
  const replies = (await pipeline.exec()) ?? []
  const answersOf = (index: number) =>
    Array.from(
      { length: COMMANDS_PER_QUEUE },
      (_, offset): Reply =>
        replies[index * COMMANDS_PER_QUEUE + offset] ?? [new Error('No reply'), null]
    )
  const spreads = await readSpreads(
    redis,
    queueNames.flatMap((name, index) => {
      const [counted, oldest] = answersOf(index).slice(5)
      return Number(counted[1] ?? 0) >= MANY
        ? [{ key: `${prefix}:${name}:failed`, oldestAt: scoreOf(oldest) }]
        : []
    }),
    now
  )

  const facts: SuggestionFacts = {
    hasSchedules: false,
    mostWaiting: 0,
    mostFailuresLastHour: 0,
    mostFailuresTenMinutes: 0,
    failuresEstimated: false,
    failuresUnclear: false,
    problem: null,
  }
  queueNames.forEach((name, index) => {
    const answers = answersOf(index)
    for (const [error] of answers) facts.problem ??= describeRefusal(error)
    const [schedules, paused, waiting, prioritized, overdue] = answers
      .slice(0, 5)
      .map(([error, value]) => (error ? null : Number(value)))

    if (schedules) facts.hasSchedules = true
    else if (schedules === null && facts.hasSchedules === false) facts.hasSchedules = null

    if (paused === null || waiting === null || prioritized === null || overdue === null) {
      facts.mostWaiting = null
    } else if (facts.mostWaiting !== null && paused === 0) {
      facts.mostWaiting = Math.max(facts.mostWaiting, waiting + prioritized + overdue)
    }

    const [counted, oldest, newest, meta, points] = answers.slice(5)
    if (counted[0] || oldest[0] || newest[0]) {
      facts.mostFailuresLastHour = null
      facts.mostFailuresTenMinutes = null
      return
    }
    const [count, prevTS, prevCount] = (meta[1] ?? []) as Array<string | null>
    const failures = failuresOf(
      now,
      { hour: Number(counted[1]), oldestAt: scoreOf(oldest), newestAt: scoreOf(newest) },
      {
        count: Number(count ?? 0),
        prevTS: Number(prevTS ?? 0),
        prevCount: Number(prevCount ?? 0),
        dataPoints: ((points[1] ?? []) as string[]).map(Number),
      },
      spreads.get(`${prefix}:${name}:failed`)
    )
    facts.failuresUnclear ||= failures.unclear
    if (facts.mostFailuresLastHour === null || facts.mostFailuresTenMinutes === null) return
    facts.mostFailuresTenMinutes = Math.max(facts.mostFailuresTenMinutes, failures.tenMinutes)
    if (failures.hour > facts.mostFailuresLastHour) {
      facts.mostFailuresLastHour = failures.hour
      facts.failuresEstimated = failures.estimated
    }
  })
  if (facts.mostFailuresLastHour === null) facts.failuresEstimated = false
  return facts
}

const COUNTS = BUCKETS + 2
interface Spread {
  tenMinutes: number
  /** In the first or the last fifth of the time since the oldest one, whichever has more. */
  atOneEnd: number
}

/** How the failed jobs that Redis still has are spread over the last hour. */
async function readSpreads(
  redis: Pick<Redis, 'pipeline'>,
  lists: Array<{ key: string; oldestAt: number }>,
  now: number
): Promise<Map<string, Spread>> {
  if (lists.length === 0) return new Map()
  const pipeline = redis.pipeline()
  for (const { key, oldestAt } of lists) {
    const fifth = (now - oldestAt) / 5
    pipeline.zcount(key, oldestAt, oldestAt + fifth)
    pipeline.zcount(key, now - fifth, '+inf')
    for (let bucket = 0; bucket < BUCKETS; bucket += 1) {
      const until = now - bucket * BUCKET_MINUTES * MINUTE_MS
      // The newest one has no end: the clocks of workers can be ahead.
      pipeline.zcount(key, until - BUCKET_MINUTES * MINUTE_MS, bucket === 0 ? '+inf' : `(${until}`)
    }
  }
  const counts = ((await pipeline.exec()) ?? []).map(([error, value]) =>
    error ? 0 : Number(value)
  )
  return new Map(
    lists.map(({ key }, index) => {
      const [atStart, atEnd, ...buckets] = counts.slice(index * COUNTS, (index + 1) * COUNTS)
      // Ten minutes, so that a burst on the border of two counts is not taken for two small ones.
      const pairs = buckets.map((count, at) => count + (buckets[at + 1] ?? 0))
      return [key, { atOneEnd: Math.max(atStart, atEnd), tenMinutes: Math.max(...pairs) }]
    })
  )
}
