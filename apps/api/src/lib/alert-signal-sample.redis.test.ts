/**
 * Checks what the monitor reads about workers, waiting jobs and schedules against real BullMQ
 * queues and a real Redis. Run it with DURABULL_TEST_REDIS_URL set to an empty, disposable Redis.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Queue, QueueEvents, Worker, type WorkerOptions } from 'bullmq'
import { Redis } from 'ioredis'
import { createWorkerNames, readQueueSignals } from './alert-signal-sample'
import type { SignalPlan } from './alert-signals'

const url = process.env.DURABULL_TEST_REDIS_URL
const MINUTE = 60_000

setDefaultTimeout(30_000)

async function until(check: () => Promise<boolean> | boolean) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('The expected state was not reached.')
}

describe.skipIf(!url)('queue signals from a real Redis', () => {
  let redis: Redis
  let queue: Queue
  let cleanups: Array<() => Promise<unknown>>

  beforeEach(() => {
    redis = new Redis(url ?? '', { maxRetriesPerRequest: null })
    queue = new Queue(`signals-${randomUUID()}`, { connection: redis })
    cleanups = []
  })
  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    await queue.obliterate({ force: true })
    await queue.close()
    redis.disconnect()
  })

  const readFrom = (plan: Partial<SignalPlan>, target: Queue, follow: string[] = []) => {
    const signals = {
      workers: [{ minWorkers: 1, missingMinutes: 1, onlyWhenWaiting: true }],
      backlogs: [],
      graceMinutes: 10,
      ...plan,
    }
    return readQueueSignals(target, signals, createWorkerNames(), {
      alwaysList: true,
      follow,
      followsAll: follow.length > 0,
    })
  }
  const read = async (plan: Partial<SignalPlan> = {}, target = queue, follow: string[] = []) =>
    (await readFrom(plan, target, follow)).signals
  const work = (
    options: Partial<WorkerOptions> = {},
    run: () => Promise<unknown> = async () => 'done'
  ) => {
    const worker = new Worker(queue.name, run, { connection: { url }, ...options })
    worker.on('error', () => {})
    cleanups.push(() => worker.close(true))
    return worker
  }
  const count = async () => {
    const workers = (await read())?.workers
    return workers && 'count' in workers ? workers.count : null
  }
  /** Makes the next run of a schedule due that long ago, as if nobody had started it. */
  async function age(id: string, minutes: number) {
    const repeat = queue.keys.repeat ?? ''
    const due = Number(await redis.zscore(repeat, id))
    const past = Date.now() - minutes * MINUTE
    const [from, to] = [due, past].map((time) => `repeat:${id}:${time}`)
    await redis.zadd(repeat, past, id)
    if (!(await redis.exists(`${queue.toKey('')}${from}`))) return past
    await redis.rename(`${queue.toKey('')}${from}`, `${queue.toKey('')}${to}`)
    if (await redis.zrem(queue.keys.delayed ?? '', from ?? '')) {
      await redis.zadd(queue.keys.delayed ?? '', past * 4096, to ?? '')
    }
    return past
  }

  it('counts the workers of this queue, with and without a name', async () => {
    expect(await count()).toBe(0)
    const events = new QueueEvents(queue.name, { connection: { url } })
    cleanups.push(() => events.close())
    await events.waitUntilReady()
    work()
    work({ name: 'eu:w:1' })
    work({ concurrency: 50 })
    await until(async () => (await count()) === 3)
    const other = new Queue(queue.name, { connection: redis, prefix: 'other' })
    cleanups.push(() => other.close())
    expect(await read({}, other)).toMatchObject({ workers: { count: 0 } })
  })

  it('leaves out the workers of a queue of the same name in another database', async () => {
    const address = new URL(url ?? '')
    address.pathname = address.pathname === '/1' ? '/2' : '/1'
    const elsewhere = new Redis(address.href, { maxRetriesPerRequest: null })
    const other = new Queue(queue.name, { connection: elsewhere })
    cleanups.push(async () => {
      await other.obliterate({ force: true })
      await other.close()
      elsewhere.disconnect()
    })
    work({ connection: { url: address.href } })
    await until(async () => {
      const workers = (await read({}, other))?.workers
      return workers != null && 'count' in workers && workers.count === 1
    })
    await queue.add('waits', {})
    expect(await read()).toMatchObject({ waiting: 1, workers: { count: 0 } })
  })

  it('counts jobs that wait, are prioritized, or are overdue and still delayed', async () => {
    await queue.add('a', {})
    await queue.add('b', {}, { priority: 3 })
    await queue.add('c', {}, { delay: 1 })
    await queue.add('d', {}, { delay: 60_000 })
    await until(async () => (await read())?.waiting === 3)
    expect(await read()).toMatchObject({ paused: false, waiting: 3, working: false })
    await queue.pause()
    expect(await read()).toMatchObject({ paused: true, waiting: 0 })
    await queue.resume()
    expect(await read()).toMatchObject({ paused: false, waiting: 3 })
  })

  it('sees a rate limit, which hides a worker whose name Redis refuses', async () => {
    expect(await read()).toMatchObject({ limitedUntil: 0 })
    let done = 0
    work({ name: 'Worker 1', limiter: { max: 1, duration: 5_000 } }, async () => {
      done += 1
    })
    await queue.addBulk(
      Array.from({ length: 3 }, (_, index) => ({ name: `job ${index}`, data: {} }))
    )
    await until(async () => done === 1 && (await queue.getActiveCount()) === 0)
    const signals = await read()
    expect(signals).toMatchObject({ workers: { count: 0 }, working: false, waiting: 2 })
    const left = (signals?.limitedUntil ?? 0) - Date.now()
    expect(left).toBeGreaterThan(0)
    expect(left).toBeLessThanOrEqual(5_100)
    // Only read for the rules that need it.
    expect(await read({ workers: [] })).toMatchObject({ limitedUntil: 0 })
  })

  it('sees that a job is being processed', async () => {
    let finish = () => {}
    work(
      {},
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    await queue.add('long', {})
    await until(async () => (await read())?.working === true)
    finish()
    await until(async () => (await read())?.working === false)
  })

  it('sees every added job, whatever its id and kind', async () => {
    const added = async () => (await read())?.added
    expect(await added()).toBe(0)
    await queue.add('a', {})
    await queue.add('b', {}, { jobId: 'own' })
    await queue.addBulk([{ name: 'c', data: {}, opts: { priority: 2 } }])
    await queue.add('d', {}, { delay: 60_000 })
    expect(await added()).toBe(4)
  })

  it('reads nothing that no rule asks for', async () => {
    expect(await read({ workers: [], graceMinutes: null })).toMatchObject({
      workers: null,
      schedules: null,
    })
  })

  describe('schedules', () => {
    const overdue = async () => (await read())?.schedules?.overdue

    it('finds a run that nobody started, delayed or waiting', async () => {
      await queue.upsertJobScheduler('hourly', { pattern: '0 * * * *', tz: 'Europe/Berlin' })
      await queue.upsertJobScheduler('ended later', {
        every: 3_600_000,
        endDate: Date.now() + 1_000,
        limit: 5,
      })
      expect(await overdue()).toEqual([])
      const due = await age('hourly', 11)
      expect(await overdue()).toEqual([
        { id: 'hourly', dueAt: due, state: 'waiting', lateSince: due },
      ])
      // The first run of an `every` schedule is due at once and waits already.
      const waiting = await age('ended later', 30)
      // Newest first.
      expect((await overdue())?.[1]).toMatchObject({ id: 'ended later', dueAt: waiting })
      await queue.removeJobScheduler('hourly')
      expect(await overdue()).toHaveLength(1)
    })

    it('is satisfied once a worker starts the run, even if that takes long', async () => {
      await queue.upsertJobScheduler('daily', { pattern: '0 3 * * *' })
      await age('daily', 60)
      expect(await overdue()).toHaveLength(1)
      let finish = () => {}
      const worker = work(
        {},
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          })
      )
      await until(async () => (await overdue())?.length === 0)
      expect(await queue.getActiveCount()).toBe(1)
      finish()
      await until(async () => (await queue.getActiveCount()) === 0)
      await worker.close()
    })

    it('keeps up with a schedule that runs all the time', async () => {
      await queue.upsertJobScheduler('fast', { every: 50 })
      let runs = 0
      work({}, async () => {
        runs += 1
      })
      await until(() => runs > 5)
      const signals = await read({ graceMinutes: 0 })
      expect(signals?.schedules?.overdue.every((item) => signals.at - item.dueAt < 1_000)).toBe(
        true
      )
    })

    it.each([
      true,
      false,
    ])('ignores schedules that have ended, jobs removed: %s', async (removed) => {
      const options = { opts: { removeOnComplete: removed } }
      await queue.upsertJobScheduler('limited', { every: 20, limit: 3 }, options)
      await queue.upsertJobScheduler('dated', { every: 20, endDate: Date.now() + 200 }, options)
      let runs = 0
      const worker = work({}, async () => {
        runs += 1
      })
      const last = async () =>
        JSON.stringify(await redis.zrange(queue.keys.repeat ?? '', 0, -1, 'WITHSCORES'))
      let before = ''
      await until(async () => {
        await new Promise((resolve) => setTimeout(resolve, 150))
        const now = await last()
        const settled = runs > 3 && now === before
        before = now
        return settled
      })
      await worker.close()
      await age('limited', 60)
      await age('dated', 60)
      // Without its last run, a limited one could also be broken.
      const unclear = removed ? 1 : 0
      expect((await read())?.schedules).toEqual({ overdue: [], truncated: false, unclear })
    })

    /** Ages the next run as if a worker had started it that long ago and planned no other one. */
    async function stop(id: string, minutes = 60, startedMinutesAgo = 30) {
      const due = await age(id, minutes)
      const key = `${queue.keys.repeat}:${id}:${due}`
      await redis.hset(key, 'processedOn', Date.now() - startedMinutesAgo * MINUTE)
      return { due, key }
    }

    it('finds a schedule whose last run started but planned no next one', async () => {
      await queue.upsertJobScheduler('broken', { every: 3_600_000 })
      const { due, key } = await stop('broken')
      expect(await overdue()).toEqual([
        { id: 'broken', dueAt: due, state: 'stopped', lateSince: expect.any(Number) },
      ])
      // A run that only just started has not had the time to plan the next one.
      await redis.hset(key, 'processedOn', Date.now())
      expect((await read())?.schedules).toMatchObject({ overdue: [], unclear: 0 })
    })

    it('knows that it cannot tell once the last run is gone', async () => {
      await queue.upsertJobScheduler('broken', { every: 3_600_000 })
      const { due, key } = await stop('broken')
      await redis.del(key)
      const gone = { overdue: [], truncated: false, unclear: 1 }
      expect((await read())?.schedules).toEqual(gone)
      // An open incident has seen that run, so it goes on until the schedule does.
      const known = async (stopped: string[]) => {
        const plan = { workers: [], backlogs: [], graceMinutes: 10 }
        const options = { follow: ['broken'], stopped }
        return (await readQueueSignals(queue, plan, createWorkerNames(), options)).signals
          ?.schedules
      }
      expect(await known([`${due}:broken`])).toMatchObject({
        overdue: [{ id: 'broken', state: 'stopped', dueAt: due }],
        unclear: 0,
      })
      expect(await known([`${due - 1}:broken`])).toEqual(gone)
      await queue.upsertJobScheduler('broken', { every: 3_600_000 })
      expect((await known([`${due}:broken`]))?.overdue).toEqual([])
    })

    it('tells a stopped schedule from an ended one by its last run', async () => {
      const day = 24 * 60 * MINUTE
      const schedules = {
        'below its limit': { every: day, limit: 5 },
        'before its end': { every: day, endDate: Date.now() + day },
        'at its limit': { every: day, limit: 1 },
        // It starts to count at two, and the schedule itself does not say so.
        'at its limit by count': { every: day, limit: 3, count: 2 },
        // The clocks may disagree on this one.
        'about to end': { every: day, endDate: Date.now() + MINUTE },
        // Its last run may have been the last one before the end date.
        'by a pattern': { pattern: '0 0 1 1 *', endDate: Date.now() + 800 * day },
        // Below its limit, but BullMQ 5.44 moved it back to a run that has a successor.
        'moved back': { every: day, limit: 5 },
        // Without a limit, that ends it by mistake.
        'moved back for good': { every: day },
      }
      for (const [id, repeat] of Object.entries(schedules)) {
        await queue.upsertJobScheduler(id, repeat)
        const { key } = await stop(id)
        if (id.startsWith('moved')) await redis.hset(key, 'nrjid', 'repeat:next')
      }
      // The older API stores the limit nowhere else.
      await queue.add('report', {}, { repeat: { every: day, limit: 1 } })
      const ids = await redis.zrange(queue.keys.repeat ?? '', 0, -1)
      await stop(ids.find((id) => !(id in schedules)) ?? '')
      const found = await read()
      expect(found?.schedules?.overdue.map(({ id, state }) => [id, state]).sort()).toEqual([
        ['before its end', 'stopped'],
        ['below its limit', 'stopped'],
        ['moved back for good', 'stopped'],
      ])
      expect(found?.schedules?.unclear).toBe(3)
    })

    it('raises no alert when the last run of an ended schedule is retried', async () => {
      await queue.upsertJobScheduler('once', { every: 3_600_000, limit: 1 })
      const worker = work({}, async () => {
        throw new Error('fails')
      })
      await until(async () => (await queue.getFailedCount()) === 1)
      await worker.close()
      await age('once', 120)
      // What BullMQ's retry removes. Its own command would look for the id from before `age`.
      const key = `${queue.keys.repeat}:once:${await redis.zscore(queue.keys.repeat ?? '', 'once')}`
      await redis.hdel(key, 'processedOn', 'finishedOn', 'failedReason')
      expect(await redis.hget(key, 'ats')).toBe('1')
      expect((await read())?.schedules).toEqual({ overdue: [], truncated: false, unclear: 0 })
    })

    it.each([
      ['kept', {}],
      ['removed', { removeOnComplete: true, removeOnFail: true }],
    ])('raises no alert when workers reach the limit, runs %s', async (kept, opts) => {
      const repeat = { every: 60, limit: 3 }
      await queue.upsertJobScheduler('every', repeat, { opts })
      await queue.upsertJobScheduler('counted', { ...repeat, limit: 4, count: 2 }, { opts })
      await queue.upsertJobScheduler('cron', { pattern: '* * * * * *', limit: 2 }, { opts })
      await queue.add('old every', {}, { ...opts, repeat })
      await queue.add('old cron', {}, { ...opts, repeat: { pattern: '* * * * * *', limit: 2 } })
      const distantEnd = Date.now() + 24 * 60 * MINUTE
      await queue.add(
        'old end',
        {},
        { ...opts, repeat: { ...repeat, limit: 2, endDate: distantEnd } }
      )
      const runs: Record<string, number> = {}
      const worker = new Worker(
        queue.name,
        async (job) => {
          const id = job.repeatJobKey ?? ''
          runs[id] = (runs[id] ?? 0) + 1
          if (runs[id] === 2) throw new Error('fails')
        },
        { connection: { url } }
      )
      cleanups.push(() => worker.close(true))
      let last = ''
      let since = Date.now()
      await until(() => {
        const now = JSON.stringify(runs)
        if (now !== last) [last, since] = [now, Date.now()]
        return Object.keys(runs).length === 6 && Date.now() - since > 2_500
      })
      await worker.close()
      const signals = await read({ graceMinutes: 1 / 60 })
      expect(signals?.schedules).toEqual({
        overdue: [],
        truncated: false,
        unclear: kept === 'kept' ? 0 : 6,
      })
    })

    it('understands repeatable jobs of the old API', async () => {
      await queue.add('report', {}, { repeat: { pattern: '0 0 1 1 *' } })
      const [id = ''] = await redis.zrange(queue.keys.repeat ?? '', 0, -1)
      const due = await age(id, 20)
      expect(await overdue()).toMatchObject([{ id, dueAt: due, state: 'waiting' }])
      // The scheme before that: a long key, and a job id that cannot be derived from it.
      await redis.del(queue.keys.repeat ?? '')
      await redis.zadd(queue.keys.repeat ?? '', due, 'report::::0 0 1 1 *')
      expect(await overdue()).toMatchObject([{ id: 'report::::0 0 1 1 *', state: 'waiting' }])
      await redis.del(queue.keys.delayed ?? '')
      expect((await read())?.schedules).toEqual({ overdue: [], truncated: false, unclear: 1 })
    })

    it('stays bounded and quick with thousands of ended schedules', async () => {
      const pipeline = redis.pipeline()
      const repeat = queue.keys.repeat ?? ''
      for (let index = 0; index < 3_000; index += 1) {
        pipeline.zadd(repeat, Date.now() - 60 * MINUTE - index, `s${index}`)
        pipeline.hset(`${repeat}:s${index}`, { ic: 1, limit: 1, every: 1000 })
      }
      await pipeline.exec()
      const startedAt = performance.now()
      const signals = await read()
      expect(performance.now() - startedAt).toBeLessThan(1_000)
      expect(signals?.schedules).toEqual({ overdue: [], truncated: true, unclear: 500 })
      // One that was missed since is found all the same.
      await queue.upsertJobScheduler('hourly', { pattern: '0 * * * *' })
      const due = await age('hourly', 11)
      expect(await overdue()).toMatchObject([{ id: 'hourly', dueAt: due }])
    })

    it('still looks at the schedules of an incident behind too many ended ones', async () => {
      const pipeline = redis.pipeline()
      const repeat = queue.keys.repeat ?? ''
      for (let index = 0; index < 600; index += 1) {
        pipeline.zadd(repeat, Date.now() - 60 * MINUTE - index, `s${index}`)
        pipeline.hset(`${repeat}:s${index}`, { ic: 1, limit: 1, every: 1000 })
      }
      await pipeline.exec()
      await queue.upsertJobScheduler('late', { pattern: '0 * * * *' })
      await age('late', 120)
      expect((await read())?.schedules).toMatchObject({ overdue: [], truncated: true })
      // Two rules can follow the same schedule.
      const follow = ['late', 's0', 'removed', 'late']
      expect((await read({}, queue, follow))?.schedules).toMatchObject({
        overdue: [{ id: 'late' }],
        truncated: false,
      })
      await redis.zadd(repeat, Date.now() + 60 * MINUTE, 'late')
      expect((await read({}, queue, follow))?.schedules).toMatchObject({
        overdue: [],
        truncated: false,
      })
    })

    it('makes IDs storable that Postgres would refuse', async () => {
      await queue.upsertJobScheduler('nul\0byte', { pattern: '0 * * * *' })
      await age('nul\0byte', 11)
      const long = `${'x'.repeat(98)}😀😀`
      await queue.upsertJobScheduler(long, { pattern: '0 * * * *' })
      await age(long, 12)
      const found = await overdue()
      expect(found).toMatchObject([
        { id: 'nulbyte', altered: true },
        { id: `${'x'.repeat(98)}\uFFFD…`, altered: true },
      ])
    })

    it('knows that it shortened an ID, however many bytes its characters have', async () => {
      const ids = ['界'.repeat(100), '界'.repeat(134), '😀'.repeat(50), `${'😀'.repeat(50)}x`]
      for (const [index, id] of ids.entries()) {
        await queue.upsertJobScheduler(id, { pattern: '0 * * * *' })
        await age(id, 11 + index)
      }
      const found = (await overdue()) ?? []
      expect(found.map(({ altered }) => altered === true)).toEqual([false, true, false, true])
      expect([found[0]?.id, found[2]?.id]).toEqual([ids[0], ids[2]])
    })

    it('finds a run that was just missed behind many old ones', async () => {
      const add = async (id: string, minutes: number) => {
        await queue.upsertJobScheduler(id, { pattern: '0 * * * *' })
        await age(id, minutes)
      }
      for (let index = 0; index < 30; index += 1) await add(`old ${index}`, 100 * 24 * 60 + index)
      await add('recent', 11)
      const found = await overdue()
      expect(found).toHaveLength(31)
      expect(found?.[0]).toMatchObject({ id: 'recent' })
    })
  })

  /** The queue as a Redis user with these permissions sees it. */
  async function as(...permissions: string[]) {
    const user = `limited-${randomUUID()}`
    await redis.call('ACL', 'SETUSER', user, 'on', '>secret', '~*', '&*', ...permissions)
    cleanups.push(() => redis.call('ACL', 'DELUSER', user))
    const limited = new Redis(url ?? '', {
      username: user,
      password: 'secret',
      maxRetriesPerRequest: null,
    })
    cleanups.push(async () => limited.disconnect())
    const restricted = new Queue(queue.name, { connection: limited })
    cleanups.push(() => restricted.close())
    return restricted
  }

  it('says that it may not list the clients', async () => {
    const restricted = await as('+@all', '-client|list')
    await queue.add('waits', {})
    expect(await read({}, restricted)).toMatchObject({
      waiting: 1,
      workers: { problem: 'forbidden' },
    })
  })

  it('says which command the Redis user may not run, but not who that is', async () => {
    const restricted = await as('+@all', '-zcount')
    expect(await readFrom({}, restricted)).toEqual({
      signals: null,
      signalsError: {
        reason: 'The Redis user is not allowed to run ZCOUNT.',
        isRefused: true,
      },
    })
  })

  it('reads everything with the permissions of a usual allow-list, which leaves out TIME', async () => {
    const restricted = await as(
      ...['read', 'write', 'blocking', 'transaction', 'scripting', 'connection', 'pubsub'].map(
        (category) => `+@${category}`
      ),
      '+info'
    )
    const { client } = restricted
    await expect((await client).time()).rejects.toThrow('NOPERM')
    work({ limiter: { max: 1, duration: 60_000 } })
    await until(async () => (await count()) === 1)
    await queue.add('first', {})
    await until(async () => (await queue.getCompletedCount()) === 1)
    await queue.add('waits', {})
    await queue.upsertJobScheduler('late', { pattern: '0 * * * *' })
    const due = await age('late', 20)
    const all = await read()
    const some = await read({}, restricted)
    expect(some).toMatchObject({
      workers: { count: 1 },
      schedules: { overdue: [{ id: 'late', dueAt: due }] },
    })
    expect(some?.waiting).toBe(all?.waiting ?? -1)
    expect(some?.waiting).toBeGreaterThan(0)
    expect(Math.abs((some?.at ?? 0) - Date.now())).toBeLessThan(1_000)
    expect(some?.limitedUntil).toBeGreaterThan(Date.now())
    expect(Math.abs((some?.limitedUntil ?? 0) - (all?.limitedUntil ?? 0))).toBeLessThan(1_000)
  })
})
