/**
 * Checks the counts behind the suggested alerts against real BullMQ queues, and that they agree
 * with what the Backlog rule counts. Run it with DURABULL_TEST_REDIS_URL set to an empty,
 * disposable Redis.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Queue, Worker } from 'bullmq'
import { Redis } from 'ioredis'
import { readQueueSnapshot } from './alert-queue-sample'
import { createWorkerNames, readQueueSignals } from './alert-signal-sample'
import { readSuggestionFacts } from './alert-suggestions'

const url = process.env.DURABULL_TEST_REDIS_URL
setDefaultTimeout(30_000)

describe.skipIf(!url)('facts behind the suggested alerts, from a real Redis', () => {
  let redis: Redis
  let queues: Queue[]

  beforeEach(() => {
    redis = new Redis(url ?? '', { maxRetriesPerRequest: null })
    queues = [1, 2].map(() => new Queue(`facts-${randomUUID()}`, { connection: redis }))
  })
  afterEach(async () => {
    for (const queue of queues) {
      await queue.obliterate({ force: true })
      await queue.close()
    }
    redis.disconnect()
  })

  const facts = (list = queues) =>
    readSuggestionFacts(
      redis,
      'bull',
      list.map((queue) => queue.name)
    )
  /** What the Backlog rule sees. */
  async function backlogOf(queue: Queue) {
    const signals = {
      workers: [],
      backlogs: [{ minWaiting: 1, backlogMinutes: 1 }],
      graceMinutes: null,
    }
    const { jobCounts } = await readQueueSnapshot(queue, queue.name, 'Redis', {
      plan: { failureMinutes: 0, countCompletions: false, trackWork: false, signals },
      newestFailure: null,
    })
    return (await readQueueSignals(queue, signals, jobCounts.waiting, createWorkerNames(), false))
      ?.waiting
  }

  it('counts waiting jobs like the Backlog rule', async () => {
    const [queue, other] = queues
    await queue.addBulk(Array.from({ length: 5 }, () => ({ name: 'waiting', data: {} })))
    await queue.add('prioritized', {}, { priority: 3 })
    await queue.add('due', {}, { delay: 1 })
    await queue.add('later', {}, { delay: 3_600_000 })
    await other.add('one', {})
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await backlogOf(queue)).toBe(7)
    expect(await facts()).toEqual({ hasSchedules: false, mostWaiting: 7, mostFailuresLastHour: 0 })

    await queue.pause()
    expect(await backlogOf(queue)).toBe(0)
    expect((await facts()).mostWaiting).toBe(1)
  })

  it('sees schedules and the failures of the last hour', async () => {
    const [queue] = queues
    const worker = new Worker(
      queue.name,
      async () => {
        throw new Error('no')
      },
      { connection: { url } }
    )
    await queue.addBulk(Array.from({ length: 3 }, () => ({ name: 'fails', data: {} })))
    for (let i = 0; i < 200 && (await queue.getFailedCount()) < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    await worker.close()
    await redis.zadd(queue.keys.failed, Date.now() - 2 * 3_600_000, 'old')
    await queue.upsertJobScheduler('nightly', { every: 3_600_000 })
    expect(await facts()).toMatchObject({ hasSchedules: true, mostFailuresLastHour: 3 })
    await redis.zrem(queue.keys.failed, 'old')
  })

  it('does not guess about a queue it cannot read', async () => {
    const [queue] = queues
    await redis.set(`bull:${queue.name}:wait`, 'not a list')
    expect((await facts()).mostWaiting).toBeNull()
    await redis.del(`bull:${queue.name}:wait`)
  })
})
