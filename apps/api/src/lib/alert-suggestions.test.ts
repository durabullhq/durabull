import { describe, expect, it } from 'bun:test'
import { readSuggestionFacts, type SuggestionFacts } from './alert-suggestions'

const MINUTE = 60_000
const NOW = 1_800_000_000_000

interface FakeQueue {
  /** When its failed jobs finished; only those that Redis still has. */
  failedAt?: number[]
  /** Failures per minute, newest first, as BullMQ metrics keep them. */
  metrics?: number[]
  /** `count`, `prevTS` and `prevCount`, if not a job of the last minute that is counted already. */
  meta?: [number, number, number]
  schedules?: number | Error
}

/** Answers the pipeline like a Redis with these queues. */
function fakeRedis(queues: Record<string, FakeQueue>) {
  const answer = (command: string, key: string, args: unknown[]) => {
    const [, name = '', ...rest] = key.split(':')
    const queue = queues[name] ?? {}
    const field = rest.join(':')
    const failedAt = [...(queue.failedAt ?? [])].sort((a, b) => a - b)
    if (field === 'repeat') return queue.schedules ?? 0
    if (command === 'zcount' && field === 'failed')
      return failedAt.filter(
        (at) =>
          at >= Number(args[0]) &&
          (args[1] === '+inf' ||
            (typeof args[1] === 'number' ? at <= args[1] : at < Number(String(args[1]).slice(1))))
      ).length
    if (command === 'zrange' && field === 'failed')
      return failedAt.length > 0 ? ['id', String(failedAt.at(Number(args[0])))] : []
    if (command === 'hmget')
      return (
        queue.meta?.map(String) ??
        (queue.metrics ? ['5000', String(NOW), '5000'] : [null, null, null])
      )
    if (command === 'lrange') return (queue.metrics ?? []).slice(0, Number(args[1]) + 1).map(String)
    return 0
  }
  const pipeline = () => {
    const replies: Array<[Error | null, unknown]> = []
    return new Proxy({} as Record<string, unknown>, {
      get: (_, command: string) =>
        command === 'exec'
          ? async () => replies
          : (key: string, ...args: unknown[]) => {
              const value = answer(command, key, args)
              replies.push(value instanceof Error ? [value, null] : [null, value])
            },
    })
  }
  return { pipeline } as unknown as Parameters<typeof readSuggestionFacts>[0]
}

const facts = (queues: Record<string, FakeQueue>) => readAt(NOW, queues)
const readAt = (now: number, queues: Record<string, FakeQueue>) =>
  readSuggestionFacts(fakeRedis(queues), 'bull', Object.keys(queues), now)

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

  it.each([
    ['a few that just happened', spread(5, 0.05)],
    ['the end of a burst that goes on', spread(100, 0.1)],
    ['the end of a burst that is over', spread(100, 0.1).map((at) => at - 4 * MINUTE)],
  ])('says that it is unclear what is normal: %s', async (_, failedAt) => {
    expect(await facts({ q: { failedAt }, quiet: {} })).toMatchObject({
      mostFailuresLastHour: failedAt.length,
      failuresEstimated: false,
      failuresUnclear: true,
    })
  })

  it('finds the worst ten minutes, also across the five-minute counts', async () => {
    const burst = spread(60, 1).map((at) => at - 14.5 * MINUTE)
    const old = NOW - 90 * MINUTE
    expect(await facts({ q: { failedAt: [old, ...spread(12, 60), ...burst] } })).toMatchObject({
      mostFailuresLastHour: 72,
      mostFailuresTenMinutes: 62,
      failuresUnclear: false,
    })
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

/**
 * A queue whose failures follow one pattern forever is asked about at many moments. The suggested
 * rule must stay quiet from then on, and still notice when much more fails than usual.
 */
describe('a failure limit from these facts', () => {
  /** What the web app makes of them, see `buildSuggestedAlerts`. */
  const limitOf = ({ mostFailuresLastHour, mostFailuresTenMinutes }: SuggestionFacts) =>
    Math.max(25, Number(mostFailuresLastHour) / 4, Number(mostFailuresTenMinutes) * 1.5)

  const HOURS = 3
  const START = NOW - HOURS * 60 * MINUTE
  /** `size` failures within `seconds`, every `every` minutes. */
  const bursts = (size: number, seconds: number, every: number) => {
    const times: number[] = []
    for (let at = START; at < NOW; at += every * MINUTE) {
      for (let index = 0; index < size; index += 1) times.push(at + (index * seconds * 1000) / size)
    }
    return times
  }
  const steady = (perMinute: number) => bursts(perMinute, 60, 1)

  function mostInWindow(times: number[]): number {
    let most = 0
    let first = 0
    times.forEach((time, index) => {
      while (times[first] <= time - 5 * MINUTE) first += 1
      most = Math.max(most, index - first + 1)
    })
    return most
  }

  /** What Redis has at that time if the workers collect metrics since `since`. */
  function metricsAt(times: number[], since: number, now: number): FakeQueue {
    const counted = times.filter((at) => at >= since && at <= now)
    const minuteOf = (at: number) => Math.floor(at / MINUTE)
    const last = minuteOf(counted.at(-1) ?? 0)
    const perMinute = Array<number>(last - minuteOf(counted[0] ?? 0) + 1).fill(0)
    for (const at of counted) perMinute[last - minuteOf(at)] += 1
    const prevTS = counted.find((at) => minuteOf(at) === last) ?? 0
    return {
      metrics: perMinute.slice(1),
      meta: [counted.length, prevTS, counted.length - perMinute[0]],
    }
  }

  const keep = (count: number) => (times: number[], now: number) => ({
    failedAt: times.filter((at) => at <= now).slice(-count),
  })
  const metricsFor = (minutes: number) => (times: number[], now: number) =>
    metricsAt(times, now - minutes * MINUTE, now)

  it.each([
    // The setups of the review.
    ['180 a minute, last 100 kept', steady(180), keep(100), 'known'],
    ['60 a minute, last 100 kept', steady(60), keep(100), 'known'],
    ['15 a minute, last 10 kept', steady(15), keep(10), 'known'],
    ['180 a minute, metrics for 2 minutes', steady(180), metricsFor(2), 'known'],
    ['180 a minute, metrics for 30 seconds', steady(180), metricsFor(0.5), 'any'],
    ['180 a minute, metrics for 3 hours', steady(180), metricsFor(180), 'known'],
    ['1,200 a minute, last 100 kept', steady(1200), keep(100), 'unclear'],
    ['100 in 5 seconds every 10 minutes, all kept', bursts(100, 5, 10), keep(1e6), 'known'],
    ['90 in 5 seconds every 30 minutes, last 100 kept', bursts(90, 5, 30), keep(100), 'any'],
    [
      '1,000 in 5 seconds every 10 minutes, last 100 kept',
      bursts(1000, 5, 10),
      keep(100),
      'unclear',
    ],
    ['300 in 90 seconds every 10 minutes, last 100 kept', bursts(300, 90, 10), keep(100), 'high'],
    ['60 in 5 seconds every 5 minutes, last 100 kept', bursts(60, 5, 5), keep(100), 'any'],
    [
      '100 in 5 seconds every 10 minutes, metrics for 3 hours',
      bursts(100, 5, 10),
      metricsFor(180),
      'known',
    ],
  ] as const)('is quiet on what is normal and notices five times as much: %s', async (_, times, state, answer) => {
    const usual = mostInWindow([...times])
    // Over half an hour and at every second of a minute.
    for (let step = 0; step < 120; step += 1) {
      const now = NOW - 40 * MINUTE + step * 15_250
      const found = await readAt(now, { q: state([...times], now) })
      if (answer === 'known' || answer === 'unclear')
        expect(found.failuresUnclear).toBe(answer === 'unclear')
      if (found.failuresUnclear) continue
      expect(limitOf(found)).toBeGreaterThan(usual)
      // In a burst that is longer than what is kept, nothing shows that it will end.
      if (answer !== 'high') expect(limitOf(found)).toBeLessThanOrEqual(Math.max(25, 5 * usual))
    }
  })
})
