import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { Job, type JobJsonRaw, Queue } from 'bullmq'
import IORedis from 'ioredis'
import { getFailedJobGroups, retryFailures } from './failed-job-groups'

// The check is a script in front of BullMQ's own, so only a real Redis can test it.
const redisUrl = process.env.DURABULL_TEST_REDIS_URL
const describeRedis = redisUrl ? describe : describe.skip

describeRedis('retrying one failure on Redis', () => {
  let redis: IORedis
  let other: IORedis
  let queue: Queue

  beforeAll(async () => {
    redis = new IORedis(redisUrl!, { maxRetriesPerRequest: null })
    other = new IORedis(redisUrl!)
    queue = new Queue('retry-failure', { connection: redis, prefix: '{durabull-test}' })
    await queue.waitUntilReady()
  })
  beforeEach(() => queue.obliterate({ force: true }))
  afterAll(async () => {
    await queue.obliterate({ force: true })
    await queue.close()
    await Promise.all([redis.quit(), other.quit()])
  })

  /** What BullMQ stores when run number `run` of a job fails. */
  async function fail(id: string, failedAt: number, run = 1, more: Record<string, string> = {}) {
    await other
      .multi()
      .lrem(queue.toKey('wait'), 0, id)
      .hset(queue.toKey(id), {
        name: 'send',
        data: '{}',
        opts: '{}',
        timestamp: 1,
        failedReason: 'HTTP 503',
        processedOn: failedAt,
        finishedOn: failedAt,
        ats: run,
        atm: run,
        ...more,
      })
      .zadd(queue.toKey('failed'), failedAt, id)
      .exec()
  }

  async function confirm() {
    const [group] = (await getFailedJobGroups(queue)).groups
    return { failures: group.failures, oldest: group.firstSeen, newest: group.lastSeen }
  }

  /** Runs `change` after everything was read and before the retry itself reaches Redis. */
  async function interleave(change: () => Promise<unknown>, work: () => Promise<unknown>) {
    const send = redis.sendCommand.bind(redis)
    let changed = false
    redis.sendCommand = ((command: Parameters<typeof send>[0], stream) => {
      const isRetry = command.name.startsWith('eval') && command.args.includes('LPUSH')
      if (changed || !isRetry) return send(command, stream)
      changed = true
      return change().then(() => send(command, stream))
    }) as typeof redis.sendCommand
    try {
      return await work()
    } finally {
      redis.sendCommand = send
      expect(changed).toBe(true)
    }
  }

  it('retries a job once, however often it is asked', async () => {
    for (let i = 0; i < 60; i++) await fail(`job-${i}`, 1_000 + i)
    const request = await confirm()

    const results = await Promise.all([1, 2, 3].map(() => retryFailures(queue, request)))

    expect(results.reduce((sum, { retried }) => sum + retried, 0)).toBe(60)
    expect(results.reduce((sum, { skipped }) => sum + skipped, 0)).toBe(120)
    expect(await queue.getWaitingCount()).toBe(60)
  })

  for (const [name, failedAt] of [
    ['at another time', 2_000],
    ['in the same millisecond', 1_000],
  ] as const) {
    it(`leaves a job alone that ran and failed again ${name} during the retry`, async () => {
      await fail('1', 1_000)
      const request = await confirm()

      const result = await interleave(
        () => fail('1', failedAt, 2),
        () => retryFailures(queue, request)
      )

      expect(result).toMatchObject({ retried: 0, skipped: 1 })
      expect(await queue.getWaitingCount()).toBe(0)
      expect(await queue.getFailedCount()).toBe(1)
    })
  }

  it('leaves a job alone that failed again in the same millisecond after the listing', async () => {
    await fail('1', 1_000)
    const request = await confirm()
    await fail('1', 1_000, 2)

    expect(await retryFailures(queue, request)).toMatchObject({ retried: 0, skipped: 1 })
    expect(await queue.getFailedCount()).toBe(1)
  })

  it('leaves the same state behind as the retry of BullMQ', async () => {
    const opts = JSON.stringify({ lifo: true })
    const parentKey = queue.toKey('parent')
    const snapshot = async () => ({
      job: await other.hgetall(queue.toKey('1')),
      failed: await queue.getFailedCount(),
      waiting: await other.lrange(queue.toKey('wait'), 0, -1),
      paused: await other.lrange(queue.toKey('paused'), 0, -1),
      marker: await other.zrange(queue.toKey('marker'), 0, -1, 'WITHSCORES'),
      dependencies: await other.smembers(`${parentKey}:dependencies`),
      unsuccessful: await other.zrange(`${parentKey}:unsuccessful`, 0, -1),
      events: (await other.xrange(queue.toKey('events'), '-', '+')).map(([, fields]) => fields),
    })
    for (const paused of [false, true]) {
      const states: unknown[] = []
      for (const guarded of [false, true]) {
        await queue.obliterate({ force: true })
        await queue.trimEvents(0)
        if (paused) await queue.pause()
        else await queue.resume()
        await other.rpush(queue.toKey(paused ? 'paused' : 'wait'), 'first')
        await other.hset(parentKey, 'name', 'parent')
        await other.zadd(`${parentKey}:unsuccessful`, 1_000, queue.toKey('1'))
        await fail('1', 1_000, 1, { opts, parentKey })
        if (guarded) await retryFailures(queue, await confirm())
        else await Job.fromJSON(queue, { id: '1', opts } as JobJsonRaw, '1').retry()
        states.push(await snapshot())
        await other.del(parentKey, `${parentKey}:dependencies`)
      }
      expect(states[1]).toEqual(states[0])
      expect(states[1]).toMatchObject({ failed: 0, dependencies: [queue.toKey('1')] })
    }
  })
})
