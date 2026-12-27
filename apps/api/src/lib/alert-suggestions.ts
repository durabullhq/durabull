import type { Redis } from 'ioredis'
import { countMetrics } from './alert-evaluator'
import { describeRefusal } from './alert-queue-sample'

/** What the suggested alerts are built from. Null is "not known", never zero or "no". */
export interface SuggestionFacts {
  hasSchedules: boolean | null
  /** The most jobs waiting in one queue, counted like the Backlog rule counts them. */
  mostWaiting: number | null
  /** The most jobs of one queue that failed within the last hour. */
  mostFailuresLastHour: number | null
  /** That number was projected from less than an hour, see `failuresOf`. */
  failuresEstimated: boolean
  /** For users to read: the permission that is missing to know more. */
  problem: string | null
}

export const UNKNOWN_FACTS: SuggestionFacts = {
  hasSchedules: null,
  mostWaiting: null,
  mostFailuresLastHour: null,
  failuresEstimated: false,
  problem: null,
}

const MINUTE_MS = 60_000
const HOUR_MINUTES = 60
/** As long as the window of the suggested rule, so that a few sudden failures stay a few. */
const MIN_SPAN_MINUTES = 5

type Reply = [error: Error | null, value: unknown]

/**
 * Queues often keep only their last failed jobs, or none. BullMQ metrics know the others. Without
 * them, a list that starts within the hour may have lost its older part, so its pace is projected.
 */
function failuresOf(
  now: number,
  [counted, oldest, meta, points]: Reply[]
): { count: number; estimated: boolean } | null {
  if (!counted || counted[0] || !oldest || oldest[0]) return null
  const kept = Number(counted[1])

  const [total, prevTS, prevCount] = (meta?.[1] ?? []) as Array<string | null>
  const metrics = countMetrics(
    {
      count: Number(total ?? 0),
      prevTS: Number(prevTS ?? 0),
      prevCount: Number(prevCount ?? 0),
      dataPoints: ((points?.[1] ?? []) as string[]).map(Number),
    },
    now,
    HOUR_MINUTES
  )
  const seen = Math.max(kept, metrics.atMost)
  // Metrics with far fewer failures than the list are not collected by every worker.
  if (metrics.covered && metrics.atMost >= 0.9 * kept) return { count: seen, estimated: false }

  const oldestAt = Number((oldest[1] as string[])[1] ?? 0)
  const spanMinutes = (now - oldestAt) / MINUTE_MS
  if (kept === 0 || spanMinutes >= HOUR_MINUTES) return { count: seen, estimated: false }
  const projected = Math.round((kept * HOUR_MINUTES) / Math.max(MIN_SPAN_MINUTES, spanMinutes))
  return { count: Math.max(seen, projected), estimated: true }
}

const COMMANDS_PER_QUEUE = 9

/**
 * One pipeline of nine small commands per queue, no key scan. The longest reply is an hour of
 * metrics, one number per minute. The caller bounds the list of queues.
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
    pipeline.hmget(`${key}metrics:failed`, 'count', 'prevTS', 'prevCount')
    pipeline.lrange(`${key}metrics:failed:data`, 0, HOUR_MINUTES)
  }
  const replies = (await pipeline.exec()) ?? []

  const facts: SuggestionFacts = {
    hasSchedules: false,
    mostWaiting: 0,
    mostFailuresLastHour: 0,
    failuresEstimated: false,
    problem: null,
  }
  for (let index = 0; index < queueNames.length; index += 1) {
    const at = index * COMMANDS_PER_QUEUE
    const answers = Array.from(
      { length: COMMANDS_PER_QUEUE },
      (_, offset): Reply => replies[at + offset] ?? [new Error('No reply'), null]
    )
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

    const failures = failuresOf(now, answers.slice(5))
    if (failures === null) {
      facts.mostFailuresLastHour = null
      facts.failuresEstimated = false
    } else if (facts.mostFailuresLastHour !== null && failures.count > facts.mostFailuresLastHour) {
      facts.mostFailuresLastHour = failures.count
      facts.failuresEstimated = failures.estimated
    }
  }
  return facts
}
