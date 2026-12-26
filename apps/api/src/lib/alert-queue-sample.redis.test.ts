/**
 * Checks the event scan against real BullMQ workers and a real Redis, which CI's unit tests do not
 * have. Run it with DURABULL_TEST_REDIS_URL set to an empty, disposable Redis.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { AlertRule } from '@durabull/dal'
import { Queue, Worker, type WorkerOptions } from 'bullmq'
import { Redis } from 'ioredis'
import { evaluateRule, planHistory, type QueueSnapshot } from './alert-evaluator'
import { countInWindow, MINUTE_MS, type QueueHistory, toSecond } from './alert-history'
import { confirmWithEvents, createScanBudget, readQueueSnapshot } from './alert-queue-sample'

const url = process.env.DURABULL_TEST_REDIS_URL

const rule = (type: AlertRule['type'], config: Record<string, number>) =>
  ({ id: 'rule', type, config }) as unknown as AlertRule
const stalled = rule('queue_stalled', { stalledMinutes: 15 })
const rate = rule('failure_rate', { rate: 0.2, windowMinutes: 15, minSample: 10 })

describe.skipIf(!url)('alert checks against a real Redis', () => {
  let redis: Redis
  let queue: Queue

  beforeEach(() => {
    redis = new Redis(url ?? '', { maxRetriesPerRequest: null })
    queue = new Queue(`alerts-${randomUUID()}`, { connection: redis })
  })
  afterEach(async () => {
    await queue.obliterate({ force: true })
    await queue.close()
    redis.disconnect()
  })

  /** Adds an event as if it had happened that long ago. Has to come before any real one. */
  const pastEvent = (minutesAgo: number, event: string) =>
    redis.xadd(queue.keys.events ?? '', `${Date.now() - minutesAgo * MINUTE_MS}-*`, 'event', event)

  async function work(jobs: number, options: Partial<WorkerOptions> = {}, failEvery = 0) {
    for (let index = 0; index < jobs; index += 1) {
      await queue.add('job', { index }, { attempts: 1 })
    }
    let left = jobs
    await new Promise<void>((resolve) => {
      const worker = new Worker(
        queue.name,
        async (job) => {
          if (failEvery > 0 && job.data.index % failEvery === 0) throw new Error('expected')
          return 'x'.repeat(1_000)
        },
        { connection: redis.duplicate(), concurrency: 10, ...options }
      )
      const settle = async () => {
        left -= 1
        if (left > 0) return
        await worker.close()
        resolve()
      }
      worker.on('completed', settle)
      worker.on('failed', settle)
    })
    // The clocks of Redis and this process agree to a few milliseconds only, and events right at the
    // reading of the totals are left to the next poll.
    await Bun.sleep(50)
  }

  /** The totals have not moved for `since` minutes, as the monitor would remember it. */
  async function check(rules: AlertRule[], since = 20, failed = 0) {
    const sampled = await readQueueSnapshot(queue, queue.name, 'Redis', {
      plan: planHistory(rules),
      newestFailure: null,
    })
    const now = new Date()
    const history: QueueHistory = {
      failuresFrom: now.getTime() - 60 * MINUTE_MS,
      completionsFrom: null,
      buckets: failed ? [{ at: toSecond(now.getTime()), failed, completed: 0 }] : [],
      gap: null,
      metricCounts: { failed: 0, completed: 0 },
      newestFailure: null,
      work: { since: now.getTime() - since * MINUTE_MS, known: true },
      scan: null,
    }
    const budget = createScanBudget()
    const snapshot: QueueSnapshot = await confirmWithEvents(
      queue,
      { ...sampled, history },
      rules,
      now,
      planHistory(rules),
      budget
    )
    return {
      snapshot,
      calls: 200 - budget.calls,
      count: snapshot.history && countInWindow(snapshot.history, now.getTime(), 15),
      results: rules.map((item) => evaluateRule(item, snapshot, null, now)),
    }
  }

  it('confirms a stall if the last job finished before the window', async () => {
    await pastEvent(30, 'added')
    await pastEvent(20, 'completed')
    await queue.add('waits', {})
    const { results, calls } = await check([stalled])
    expect(results[0]).toMatchObject({ triggered: true, available: true })
    expect(calls).toBe(1)
  })

  for (const metrics of [undefined, { maxDataPoints: 60 }]) {
    it(`sees jobs that are removed at once, ${metrics ? 'with' : 'without'} metrics`, async () => {
      await pastEvent(30, 'added')
      await work(20, { removeOnComplete: { count: 0 }, metrics })
      await queue.add('waits', {})
      const { snapshot, results } = await check([stalled])
      expect(snapshot.jobCounts).toMatchObject({ completed: 0, waiting: 1 })
      expect(results[0]).toMatchObject({ triggered: false, available: true })
      expect(snapshot.completedMetrics.count).toBe(metrics ? 20 : 0)
      expect((snapshot.completedMetrics.prevTS ?? 0) > 0).toBe(metrics !== undefined)
    })
  }

  it('counts completed jobs for the failure rate, across several pages', async () => {
    await pastEvent(30, 'added')
    await work(600, { removeOnComplete: { count: 0 }, removeOnFail: { count: 0 } }, 10)
    const { count, results, calls } = await check([rate], 0, 60)
    expect(count).toMatchObject({ failed: 60, completed: 540 })
    expect(calls).toBeGreaterThan(1)
    expect(results[0]).toMatchObject({ triggered: false, available: true })
  })

  it('reports the failure rate once it is certain', async () => {
    await pastEvent(30, 'added')
    await work(30, { removeOnComplete: { count: 0 } }, 2)
    const { results } = await check([rate], 0, 15)
    expect(results[0]).toMatchObject({ triggered: true, context: { rate: 0.5 } })
  })

  it('cannot tell if the stream does not reach back far enough', async () => {
    await queue.add('waits', {})
    const { results, snapshot } = await check([stalled])
    expect(results[0]).toMatchObject({ triggered: false, available: false })
    expect(snapshot.history?.scan).toMatchObject({ trimmed: true })
  })

  it('leaves paused and rate limited queues alone', async () => {
    await pastEvent(30, 'added')
    await queue.add('waits', {})
    await queue.rateLimit(60_000)
    expect((await check([stalled])).results[0]).toMatchObject({ triggered: false, available: true })
    await queue.removeRateLimitKey()
    expect((await check([stalled])).results[0]).toMatchObject({ triggered: true })
    // The counter of a worker's own limit does not say whether that limit is reached.
    await redis.set(queue.keys.limiter ?? '', '3', 'PX', 60_000)
    expect((await check([stalled])).results[0]).toMatchObject({ triggered: true })
    // A limit that still has room does not explain the silence.
    await queue.setGlobalRateLimit(10, 60_000)
    await redis.set(queue.keys.limiter ?? '', '3', 'PX', 60_000)
    expect((await check([stalled])).results[0]).toMatchObject({ triggered: true })
    await queue.pause()
    // With a job still running, or the queue would simply be idle.
    await redis.lpush(queue.keys.active ?? '', 'running')
    expect((await check([stalled])).results[0]).toMatchObject({ triggered: false, available: true })
    await redis.del(queue.keys.active ?? '')
  })

  it('reads the whole default stream in a bounded number of short calls', async () => {
    await pastEvent(30, 'added')
    const pipeline = redis.pipeline()
    for (let index = 0; index < 9_900; index += 1) {
      const event = index % 4 === 0 ? 'completed' : 'waiting'
      pipeline.xadd(
        queue.keys.events ?? '',
        '*',
        'event',
        event,
        'jobId',
        String(index),
        'returnvalue',
        'x'.repeat(200)
      )
    }
    await pipeline.exec()
    const { calls, count } = await check([rate], 0, 60)
    expect(calls).toBeLessThanOrEqual(10)
    expect(count?.completed).toBe(2_475)
  })

  it('counts prioritized jobs and overdue delayed ones as waiting', async () => {
    await pastEvent(30, 'added')
    await queue.add('later', {}, { delay: 3_600_000 })
    expect((await check([stalled])).snapshot.jobCounts.waiting).toBe(0)
    await queue.add('soon', {}, { delay: 1 })
    await Bun.sleep(20)
    expect((await check([stalled])).snapshot.jobCounts.waiting).toBe(1)
    await queue.add('first', {}, { priority: 2 })
    const { snapshot, results } = await check([stalled])
    expect(snapshot.jobCounts.waiting).toBe(1)
    expect(results[0]).toMatchObject({ triggered: true })
  })

  it('counts new failures although the queue keeps only the last few', async () => {
    const plan = planHistory([rule('failure_threshold', { count: 5, windowMinutes: 5 })])
    const read = (newestFailure: number | null) =>
      readQueueSnapshot(queue, queue.name, 'Redis', { plan, newestFailure })
    expect((await read(null)).newFailures).toEqual({ count: 0, newest: 0 })
    await work(12, { removeOnFail: { count: 5 }, concurrency: 1 }, 1)
    const first = await read(0)
    expect(first).toMatchObject({ jobCounts: { failed: 5 }, newFailures: { count: 5 } })
    await Bun.sleep(5)
    await work(3, { removeOnFail: { count: 5 }, concurrency: 1 }, 1)
    const second = await read(first.newFailures?.newest ?? 0)
    expect(second).toMatchObject({ jobCounts: { failed: 5 }, newFailures: { count: 3 } })
    expect((await read(second.newFailures?.newest ?? 0)).newFailures?.count).toBe(0)
  })

  it('leaves events after the totals to the next poll', async () => {
    await pastEvent(30, 'added')
    const plan = planHistory([rate])
    const readAt = Date.now()
    await Bun.sleep(20)
    await work(5, {}, 1)
    const now = new Date()
    const earlier = toSecond(now.getTime() - 5 * MINUTE_MS)
    const history: QueueHistory = {
      failuresFrom: now.getTime() - 60 * MINUTE_MS,
      completionsFrom: null,
      buckets: [{ at: earlier, failed: 20, completed: 0 }],
      gap: null,
      metricCounts: { failed: 0, completed: 0 },
      newestFailure: null,
      work: null,
      scan: null,
    }
    const sampled = await readQueueSnapshot(queue, queue.name, 'Redis')
    const confirmed = await confirmWithEvents(
      queue,
      { ...sampled, readAt, history },
      [rate],
      now,
      plan,
      createScanBudget()
    )
    expect(confirmed.history?.buckets).toEqual([{ at: earlier, failed: 20, completed: 0 }])
    expect(confirmed.history?.scan?.open).toEqual({ failed: 5, completed: 0 })
  })

  it('tells the jobs of earlier polls apart, across several calls', async () => {
    await pastEvent(30, 'added')
    const add = async (minutesAgo: number, count: number) => {
      const pipeline = redis.pipeline()
      const at = Date.now() - minutesAgo * MINUTE_MS
      for (let index = 0; index < count; index += 1) {
        pipeline.xadd(queue.keys.events ?? '', `${at}-*`, 'event', 'failed')
      }
      await pipeline.exec()
    }
    await add(4, 1_200)
    await add(2, 900)
    const sampled = await readQueueSnapshot(queue, queue.name, 'Redis')
    const now = Date.now()
    const poll = toSecond(now - 3 * MINUTE_MS)
    const confirm = async (failed: number, scan: QueueHistory['scan']) => {
      const history: QueueHistory = {
        failuresFrom: now - 60 * MINUTE_MS,
        completionsFrom: null,
        buckets: [
          { at: poll, failed, completed: 0 },
          { at: toSecond(now), failed: 900, completed: 0 },
        ],
        gap: null,
        metricCounts: { failed: 0, completed: 0 },
        newestFailure: null,
        work: null,
        scan,
      }
      const budget = createScanBudget()
      const { history: result } = await confirmWithEvents(
        queue,
        { ...sampled, history },
        [rate],
        new Date(now),
        planHistory([rate]),
        budget
      )
      expect(200 - budget.calls).toBe(3)
      return result?.buckets.reduce((sum, bucket) => sum + bucket.failed, 0)
    }
    // 30 more than the stream has are kept.
    expect(await confirm(1_230, null)).toBe(2_130)
    // The last scan began its totals before the 1,200, and had 1,000 of them already.
    const until = now - 5 * MINUTE_MS
    const last = { from: now - 60 * MINUTE_MS, to: poll, until, trimmed: false, empty: false }
    const ahead = { failed: 1_000, completed: 0 }
    expect(await confirm(1_000, { ...last, ahead })).toBe(2_100)
  })

  it('dates events as finely as the queue is polled', async () => {
    await pastEvent(30, 'added')
    for (let index = 0; index < 3; index += 1) await pastEvent(70 / 60, 'failed')
    for (let index = 0; index < 4; index += 1) await pastEvent(50 / 60, 'failed')
    const sampled = await readQueueSnapshot(queue, queue.name, 'Redis')
    const now = new Date()
    const recentFailures = async (pollIntervalMs: number) => {
      const history: QueueHistory = {
        failuresFrom: now.getTime() - 60 * MINUTE_MS,
        completionsFrom: null,
        buckets: [{ at: toSecond(now.getTime() - 10 * MINUTE_MS), failed: 3, completed: 0 }],
        gap: null,
        metricCounts: { failed: 0, completed: 0 },
        newestFailure: null,
        work: null,
        scan: null,
        pollIntervalMs,
      }
      const confirmed = await confirmWithEvents(
        queue,
        { ...sampled, history },
        [rate],
        now,
        planHistory([rate]),
        createScanBudget()
      )
      // As the next polls see it: the last minute from now, and from 30 seconds later.
      return [0, 30_000].map(
        (later) =>
          confirmed.history && countInWindow(confirmed.history, now.getTime() + later, 1).failed
      )
    }
    expect(await recentFailures(5_000)).toEqual([4, 0])
  })

  it('reads less at once if the entries are large', async () => {
    await pastEvent(30, 'added')
    for (let index = 0; index < 200; index += 1) {
      await redis.xadd(
        queue.keys.events ?? '',
        '*',
        'event',
        'completed',
        'returnvalue',
        'x'.repeat(100_000)
      )
    }
    const started = performance.now()
    const { calls, count } = await check([rate], 0, 60)
    console.log(
      `200 entries of 100 KB: ${calls} calls, ${(performance.now() - started) / calls} ms each`
    )
    expect(calls).toBeGreaterThan(5)
    expect(count?.completed).toBeGreaterThan(150)
  })
})
