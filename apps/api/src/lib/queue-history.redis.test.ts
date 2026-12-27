/**
 * Runs the script against real BullMQ workers and a real Redis, which CI's unit tests do not have.
 * Set DURABULL_TEST_REDIS_URL to a disposable Redis to run it.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { RedisConnection } from '@durabull/dal'
import { decodeQueueHistoryEntry, queueHistoryKey, queueHistoryRepository } from '@durabull/dal'
import { Queue, Worker, type WorkerOptions } from 'bullmq'
import { Redis } from 'ioredis'
import {
  measureThroughput,
  parseQueueReading,
  QUEUE_READING_SCRIPT,
  type QueueReading,
} from './queue-history-reading'
import { QUEUE_HISTORY_INTERVAL_MS, sampleQueueHistory } from './queue-history-sampler'

const url = process.env.DURABULL_TEST_REDIS_URL

describe.skipIf(!url)('queue history against a real Redis', () => {
  let redis: Redis
  let queue: Queue

  beforeEach(() => {
    redis = new Redis(url ?? '', { maxRetriesPerRequest: null })
    queue = new Queue(`history-${randomUUID()}`, { connection: redis })
  })
  afterEach(async () => {
    await queue.obliterate({ force: true })
    await queue.close()
    redis.disconnect()
  })

  async function run(bases: string[], since: number[]) {
    const reply = await redis.eval(
      QUEUE_READING_SCRIPT,
      bases.length,
      ...bases,
      Date.now(),
      ...since
    )
    const [time, ...lines] = reply as [number, ...string[]]
    return { at: Number(time), lines }
  }
  async function take(since = 0): Promise<QueueReading & { at: number }> {
    const { at, lines } = await run([`bull:${queue.name}:`], [since])
    const reading = parseQueueReading(lines[0])
    if (!reading) throw new Error(`unreadable: ${lines[0]}`)
    return { ...reading, at }
  }

  /** Works off `jobs` new jobs, every fifth of which fails. */
  async function work(jobs: number, options: Partial<WorkerOptions> = {}) {
    await queue.addBulk(
      Array.from({ length: jobs }, (_, index) => ({ name: 'job', data: { index } }))
    )
    let left = jobs
    const { promise, resolve } = Promise.withResolvers<void>()
    const worker = new Worker(
      queue.name,
      async (job) => {
        if (job.data.index % 5 === 0) throw new Error('expected')
      },
      { connection: redis.duplicate(), concurrency: 10, ...options }
    )
    const settle = () => {
      left -= 1
      if (left === 0) resolve()
    }
    worker.on('completed', settle)
    worker.on('failed', settle)
    await promise
    await worker.close()
  }

  /** Takes one sample as a Redis user with these permissions and returns the stored row. */
  async function sampleAs(permissions: string[]) {
    const name = `history-${randomUUID()}`
    await redis.call('ACL', 'SETUSER', name, 'on', '>secret', '~*', '&*', ...permissions)
    const limited = new Redis(url ?? '', { username: name, password: 'secret' })
    const names = spyOn(queueHistoryRepository, 'listQueueNames').mockResolvedValue([queue.name])
    const record = spyOn(queueHistoryRepository, 'record').mockResolvedValue(true)
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    const connection = { id: randomUUID(), url, prefix: 'bull' } as RedisConnection
    try {
      await sampleQueueHistory({ connection, redis: limited, shared: true })
      return record.mock.calls[0]?.[0]
    } finally {
      names.mockRestore()
      record.mockRestore()
      errors.mockRestore()
      limited.disconnect()
      await redis.call('ACL', 'DELUSER', name)
    }
  }

  it('works for a Redis user who may not run TIME', async () => {
    await queue.add('waits', {})
    // What BullMQ needs. TIME is in none of these categories.
    const allowed =
      '+@read +@write +@blocking +@transaction +@scripting +@connection +@pubsub +info'
    expect(await sampleAs(allowed.split(' '))).toMatchObject({ waiting: 1, sampledQueues: 1 })
  })

  it('stores the fact that a Redis user may not read the queues', async () => {
    await queue.add('waits', {})
    for (const refused of [['-eval', '-evalsha'], ['-@read']]) {
      expect(await sampleAs(['+@all', ...refused])).toMatchObject({
        queueCount: 1,
        sampledQueues: 0,
        sampledThrough: '',
      })
    }
  })

  it('reads every state of a queue', async () => {
    await queue.add('waits', {})
    await queue.add('first', {}, { priority: 3 })
    await queue.add('later', {}, { delay: 60_000 })
    expect(await take()).toMatchObject({
      waiting: 2,
      delayed: 1,
      active: 0,
      failed: 0,
      jobCounter: 3,
      metricsCompleted: null,
      oldestWaitingSeconds: 0,
    })
    await queue.pause()
    expect((await take()).waiting).toBe(2)
  })

  it('tells queues that do not exist and keys of another type apart', async () => {
    const [missing, broken] = [`bull:${queue.name}-none:`, `bull:${queue.name}-broken:`]
    await redis.set(`${broken}wait`, 'text')
    await queue.add('waits', {})
    const { lines } = await run([missing, broken, `bull:${queue.name}:`], [0, 0, 0])
    await redis.del(`${broken}wait`)
    expect(parseQueueReading(lines[0])).toBeNull()
    expect(lines[0]).not.toBe('')
    expect(lines[1]).toBe('')
    expect(parseQueueReading(lines[2])?.waiting).toBe(1)
  })

  it('counts from the time given for each queue', async () => {
    const [a, b] = [`bull:${queue.name}-a:`, `bull:${queue.name}-b:`]
    for (const base of [a, b]) await redis.zadd(`${base}completed`, 10, '1', 20, '2', 30, '3')
    const each = await run([a, b], [10, 20])
    const shared = await run([a, b], [20])
    await redis.del(`${a}completed`, `${b}completed`)
    const recent = (line: string) => Number(line.split(' ')[10])
    expect(each.lines.map(recent)).toEqual([2, 1])
    expect(shared.lines.map(recent)).toEqual([1, 1])
  })

  it('knows since when a delayed job has been ready', async () => {
    const job = await queue.add('late', { text: 'x' }, { delay: 40_000, attempts: 3 })
    await job.promote()
    const added = Date.now() - 100_000
    await redis.hset(`bull:${queue.name}:${job.id}`, 'timestamp', added)
    const { oldestWaitingSeconds } = await take()
    expect(oldestWaitingSeconds).toBeGreaterThanOrEqual(60)
    expect(oldestWaitingSeconds).toBeLessThan(70)
  })

  it('counts finished jobs that are kept, without worker metrics', async () => {
    await queue.waitUntilReady()
    const before = await take()
    await work(50)
    expect(measureThroughput(before, await take(before.at))).toEqual({
      added: 50,
      completed: 40,
      failures: 10,
      gap: null,
    })
  })

  it('counts finished jobs that are removed only with worker metrics', async () => {
    await queue.waitUntilReady()
    const removed = { removeOnComplete: { count: 0 }, removeOnFail: { count: 0 } }
    const first = await take()
    await work(50, removed)
    const second = await take(first.at)
    expect(measureThroughput(first, second)).toEqual({
      added: 50,
      completed: null,
      failures: null,
      gap: 'untraceable',
    })
    await work(50, { ...removed, metrics: { maxDataPoints: 60 } })
    expect(measureThroughput(second, await take(second.at))).toEqual({
      added: 50,
      completed: 40,
      failures: 10,
      gap: null,
    })
  })

  it('takes samples by the hash of the script', async () => {
    await queue.waitUntilReady()
    const names = spyOn(queueHistoryRepository, 'listQueueNames').mockResolvedValue([queue.name])
    const record = spyOn(queueHistoryRepository, 'record').mockResolvedValue(true)
    const connection = { id: randomUUID(), url, prefix: 'bull' } as RedisConnection
    const sample = () => sampleQueueHistory({ connection, redis, shared: true })
    try {
      await sample()
      await work(10)
      setSystemTime(new Date(Date.now() + QUEUE_HISTORY_INTERVAL_MS))
      await sample()
      expect(record).toHaveBeenCalledTimes(2)
      const row = record.mock.calls[1]?.[0]
      expect(row).toMatchObject({ added: 10, completed: 8, failures: 2, failed: 2 })
      expect(row?.countedSeconds).toBeGreaterThanOrEqual(300)
      const entry = decodeQueueHistoryEntry(row?.queues[queueHistoryKey(queue.name)] ?? 'x')
      expect(entry).toMatchObject({ added: 10, completed: 8, failures: 2, gap: null })
    } finally {
      setSystemTime()
      names.mockRestore()
      record.mockRestore()
    }
  })

  it('counts jobs with a stamp from the future once', async () => {
    await queue.waitUntilReady()
    const key = `bull:${queue.name}:completed`
    const first = await take()
    await redis.zadd(key, Date.now() + 60_000, 'ahead', Date.now() - 60_000, 'behind')
    const second = await take(first.at)
    expect(second).toMatchObject({ completed: 2, recentCompleted: 1, aheadCompleted: 1 })
    expect(measureThroughput(first, second).completed).toBe(2)
    expect(measureThroughput(second, await take(second.at)).completed).toBe(0)
  })
})
