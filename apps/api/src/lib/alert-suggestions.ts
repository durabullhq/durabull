import type { Redis } from 'ioredis'

/** What the suggested alerts are built from. Null is "not known", never zero. */
export interface SuggestionFacts {
  hasSchedules: boolean
  /** The most jobs waiting in one queue, counted like the Backlog rule counts them. */
  mostWaiting: number | null
  /** The most jobs of one queue that failed within the last hour and are still in Redis. */
  mostFailuresLastHour: number | null
}

const HOUR_MS = 3_600_000
const COMMANDS_PER_QUEUE = 6

/**
 * One pipeline of six O(1) or O(log n) commands per queue, no key scan. The caller bounds the
 * list of queues.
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
    pipeline.zcount(`${key}failed`, now - HOUR_MS, '+inf')
  }
  const replies = (await pipeline.exec()) ?? []

  const facts: SuggestionFacts = { hasSchedules: false, mostWaiting: 0, mostFailuresLastHour: 0 }
  const largest = (known: number | null, value: number | null) =>
    known === null || value === null ? null : Math.max(known, value)
  for (let index = 0; index < queueNames.length; index += 1) {
    const at = index * COMMANDS_PER_QUEUE
    const [schedules, paused, waiting, prioritized, overdue, failures] = Array.from(
      { length: COMMANDS_PER_QUEUE },
      (_, offset) => {
        const [error, value] = replies[at + offset] ?? [new Error('No reply')]
        return error ? null : Number(value)
      }
    )
    if (schedules) facts.hasSchedules = true
    const total =
      paused === null || waiting === null || prioritized === null || overdue === null
        ? null
        : paused === 1
          ? 0
          : waiting + prioritized + overdue
    facts.mostWaiting = largest(facts.mostWaiting, total)
    facts.mostFailuresLastHour = largest(facts.mostFailuresLastHour, failures)
  }
  return facts
}
