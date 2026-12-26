import { describe, expect, it } from 'bun:test'
import { readSuggestionFacts } from './alert-suggestions'

const MINUTE = 60_000
const NOW = 1_800_000_000_000

interface FakeQueue {
  /** When its failed jobs finished; only those that Redis still has. */
  failedAt?: number[]
  /** Failures per minute, newest first, as BullMQ metrics keep them. */
  metrics?: number[]
  schedules?: number | Error
}

/** Answers the pipeline like a Redis with these queues. */
function fakeRedis(queues: Record<string, FakeQueue>) {
  const replies: Array<[Error | null, unknown]> = []
  const answer = (command: string, key: string, args: unknown[]) => {
    const [, name = '', ...rest] = key.split(':')
    const queue = queues[name] ?? {}
    const field = rest.join(':')
    const failedAt = [...(queue.failedAt ?? [])].sort((a, b) => a - b)
    if (field === 'repeat') return queue.schedules ?? 0
    if (command === 'zcount' && field === 'failed')
      return failedAt.filter((at) => at >= Number(args[0])).length
    if (command === 'zrange' && field === 'failed')
      return failedAt.length > 0 ? ['id', String(failedAt[0])] : []
    if (command === 'hmget')
      return queue.metrics ? ['5000', String(NOW), '5000'] : [null, null, null]
    if (command === 'lrange') return (queue.metrics ?? []).slice(0, Number(args[1]) + 1).map(String)
    return 0
  }
  const pipeline = new Proxy({} as Record<string, unknown>, {
    get: (_, command: string) =>
      command === 'exec'
        ? async () => replies
        : (key: string, ...args: unknown[]) => {
            const value = answer(command, key, args)
            replies.push(value instanceof Error ? [value, null] : [null, value])
          },
  })
  return { pipeline: () => pipeline } as unknown as Parameters<typeof readSuggestionFacts>[0]
}

const facts = (queues: Record<string, FakeQueue>) =>
  readSuggestionFacts(fakeRedis(queues), 'bull', Object.keys(queues), NOW)

/** `count` failures, evenly spread over the last `minutes`. */
const spread = (count: number, minutes: number) =>
  Array.from({ length: count }, (_, index) => NOW - ((index + 1) * minutes * MINUTE) / count)

describe('readSuggestionFacts', () => {
  it('counts the failures of the last hour if Redis still has all of them', async () => {
    expect(await facts({ q: { failedAt: [...spread(120, 60), NOW - 90 * MINUTE] } })).toMatchObject(
      {
        mostFailuresLastHour: 120,
        failuresEstimated: false,
      }
    )
  })

  it('estimates the hour of a queue that keeps only its last failed jobs', async () => {
    // removeOnFail: { count: 100 } at 1,000 failures an hour: the 100 kept ones span six minutes.
    expect(await facts({ q: { failedAt: spread(100, 6) }, quiet: {} })).toMatchObject({
      mostFailuresLastHour: 1000,
      failuresEstimated: true,
    })
  })

  it('does not make a wave out of a few failures that just happened', async () => {
    const found = await facts({ q: { failedAt: spread(5, 0.05) } })
    expect(found.mostFailuresLastHour).toBe(60)
  })

  it('takes the failures from BullMQ metrics when jobs are removed at once', async () => {
    expect(await facts({ q: { metrics: Array.from({ length: 80 }, () => 20) } })).toMatchObject({
      mostFailuresLastHour: 1200,
      failuresEstimated: false,
    })
  })

  it('prefers metrics that cover the hour to an estimate', async () => {
    const metrics = [...Array.from({ length: 6 }, () => 20), ...Array.from({ length: 74 }, () => 0)]
    expect(await facts({ q: { metrics, failedAt: spread(120, 5.9) } })).toMatchObject({
      mostFailuresLastHour: 120,
      failuresEstimated: false,
    })
  })

  it('knows of schedules if one queue has some, and otherwise only if all could be read', async () => {
    const denied = new Error('NOPERM')
    expect((await facts({ a: { schedules: denied }, b: { schedules: 2 } })).hasSchedules).toBe(true)
    expect((await facts({ a: { schedules: denied }, b: {} })).hasSchedules).toBeNull()
    expect((await facts({ a: {}, b: {} })).hasSchedules).toBe(false)
  })
})
