import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  closeDb,
  getDb,
  organization,
  queueHistory,
  queueHistoryKey,
  queueHistoryRepository,
  queueHistorySource,
  type RedisConnection,
  redisConnection,
  redisDiscoveredQueue,
  redisDiscoveredQueueRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { setBackgroundOwner } from './background-tasks'
import { __queueHistoryTestUtils, getQueueHistory, maintainQueueHistory } from './queue-history'
import {
  __queueHistorySamplerTestUtils,
  isQueueHistoryDue,
  MAX_SAMPLED_QUEUES,
  sampleQueueHistory,
} from './queue-history-sampler'

const ORG = 'queue-history-org'
const CONNECTION = '99999999-9999-4999-8999-999999999999'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const NOW = Date.parse('2026-11-20T10:30:00Z')
const mutableEnv = env as { DATABASE_URL?: string; DURABULL_QUEUE_HISTORY_ENABLED?: boolean }
const originalUrl = mutableEnv.DATABASE_URL
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''
let connection: RedisConnection

type Counters = Record<string, string | undefined>
interface FakeOptions {
  /** Replies per queue prefix, e.g. "bull:mail:". */
  queues: Counters
  scriptKnown?: boolean
  fail?: (keys: string[]) => Error | null
  hang?: () => boolean
}

const SOURCE = queueHistorySource('redis://localhost:6379/0', 'bull')

/** 17 numbers in the order of the script. `kept` jobs completed since the last reading. */
function counters(values: Partial<Record<'wait' | 'failed' | 'id' | 'done' | 'kept', number>>) {
  const { wait = 0, failed = 0, id = -1, done = -1, kept = 0 } = values
  return `${wait} 0 0 0 0 0 ${failed} ${id} ${done} -1 ${kept} 0 1 ${kept} 0 0 -1`
}

function fakeRedis(options: FakeOptions) {
  const calls = { scripts: [] as string[][], loads: 0, roundTrips: 0, disconnects: 0 }
  let known = options.scriptKnown ?? true
  const redis = {
    pipeline() {
      const batches: Array<{ keys: string[]; text: boolean }> = []
      return {
        evalsha(_sha: string, count: number, ...rest: Array<string | number>) {
          batches.push({ keys: rest.slice(0, count).map(String), text: false })
        },
        eval(_text: string, count: number, ...rest: Array<string | number>) {
          batches.push({ keys: rest.slice(0, count).map(String), text: true })
        },
        async exec() {
          calls.roundTrips += 1
          if (options.hang?.()) return new Promise(() => {})
          return batches.map(({ keys, text }) => {
            if (text) {
              calls.loads += 1
              known = true
            }
            if (!known) return [new Error('NOSCRIPT No matching script')]
            calls.scripts.push(keys)
            const error = options.fail?.(keys)
            if (error) return [error]
            return [null, [Date.now(), ...keys.map((key) => options.queues[key] ?? '')]]
          })
        },
      }
    },
    disconnect() {
      calls.disconnects += 1
    },
  }
  return { redis: redis as unknown as Redis, calls }
}

async function discover(names: string[], createdAt = new Date(NOW - 60 * DAY)) {
  await redisDiscoveredQueueRepository.upsertConfirmedQueues(CONNECTION, names, createdAt)
  const db = await getDb()
  await db.update(redisDiscoveredQueue).set({ createdAt })
}

function read(overrides: Partial<Parameters<typeof getQueueHistory>[0]> = {}) {
  const now = Date.now()
  const requestedMinutes = overrides.requestedMinutes ?? 60
  return getQueueHistory({
    connectionId: CONNECTION,
    source: SOURCE,
    from: new Date(now - requestedMinutes * MINUTE),
    to: new Date(now),
    requestedMinutes,
    targetPoints: 300,
    compare: false,
    visibleDays: null,
    retentionDays: 30,
    ...overrides,
  })
}

const storedRows = async () => (await getDb()).select().from(queueHistory)

describe('queue history', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-queue-history-api-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = undefined
    await closeDb()
  })

  beforeEach(async () => {
    setSystemTime(new Date(NOW))
    __queueHistorySamplerTestUtils.reset()
    __queueHistoryTestUtils.reset()
    mutableEnv.DURABULL_QUEUE_HISTORY_ENABLED = undefined
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: 'History', slug: ORG, createdAt: now, updatedAt: now })
    ;[connection] = await db
      .insert(redisConnection)
      .values({
        id: CONNECTION,
        name: 'Redis',
        url: 'redis://localhost:6379/0',
        environment: 'development',
        isDefault: true,
        organizationId: ORG,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
  })

  afterEach(() => {
    setSystemTime()
    setBackgroundOwner(null)
  })

  afterAll(async () => {
    await closeDb()
    mutableEnv.DATABASE_URL = originalUrl
    if (originalDir) process.env.DURABULL_PGLITE_DIR = originalDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(directory, { recursive: true, force: true })
  })

  describe('sampling', () => {
    it('stores depths first and throughput from the second sample on', async () => {
      await discover(['mail', 'idle', 'gone'])
      const queues: Counters = {
        'bull:mail:': counters({ wait: 4, id: 100, done: 90 }),
        'bull:idle:': counters({ id: 7 }),
      }
      const { redis, calls } = fakeRedis({ queues })
      await sampleQueueHistory({ connection, redis })
      expect(calls.disconnects).toBe(1)
      setSystemTime(new Date(NOW + 5 * MINUTE))
      queues['bull:mail:'] = counters({ wait: 6, id: 160, done: 148 })
      await sampleQueueHistory({ connection, redis })

      const mail = await read({ queueName: 'mail' })
      const points = mail.series.filter((point) => point.sampleCount > 0)
      expect(points).toHaveLength(2)
      expect(points[0]).toMatchObject({
        waiting: 4,
        addedPerMinute: null,
        completedPerMinute: null,
      })
      expect(points[1]).toMatchObject({ waiting: 6, addedPerMinute: 12, completedPerMinute: 11.6 })
      expect(mail.completed).toEqual({ status: 'available', reason: null })
      // Never a zero for the time before the first sample.
      expect(mail.series[0]).toMatchObject({ sampleCount: 0, waiting: null })

      const idle = await read({ queueName: 'idle' })
      expect(idle.series.at(-1)).toMatchObject({ waiting: 0, addedPerMinute: 0 })
      const gone = await read({ queueName: 'gone' })
      expect(gone.range.sampledBuckets).toBe(0)
      expect((await read()).series.at(-1)).toMatchObject({ waiting: 6, addedPerMinute: 12 })
    })

    it('samples once per interval, also after a failure', async () => {
      await discover(['mail'])
      const error = spyOn(console, 'error').mockImplementation(() => {})
      const { redis, calls } = fakeRedis({
        queues: {},
        fail: () => new Error('LOADING Redis is loading'),
      })
      expect(isQueueHistoryDue(CONNECTION)).toBe(true)
      await sampleQueueHistory({ connection, redis })
      expect(isQueueHistoryDue(CONNECTION)).toBe(false)
      await sampleQueueHistory({ connection, redis })
      expect(calls.roundTrips).toBe(1)
      expect(await storedRows()).toHaveLength(0)
      expect(isQueueHistoryDue(CONNECTION, NOW + 5 * MINUTE)).toBe(true)
      error.mockRestore()
    })

    it('keeps the client of the queues open and closes its own', async () => {
      const shared = fakeRedis({ queues: {} })
      await sampleQueueHistory({ connection, redis: shared.redis, shared: true })
      expect(shared.calls.disconnects).toBe(0)
      const unreachable = fakeRedis({ queues: {} })
      await sampleQueueHistory({ connection, redis: unreachable.redis, unreachable: true })
      expect(unreachable.calls).toMatchObject({ disconnects: 1, roundTrips: 0 })
    })

    it('loads the script only when Redis does not know it', async () => {
      await discover(['mail'])
      const { redis, calls } = fakeRedis({
        queues: { 'bull:mail:': counters({ id: 1 }) },
        scriptKnown: false,
      })
      await sampleQueueHistory({ connection, redis })
      expect(calls).toMatchObject({ loads: 1, roundTrips: 2 })
      expect(await storedRows()).toHaveLength(1)
    })

    it('reads queue by queue when keys of different slots are refused, and remembers it', async () => {
      connection = { ...connection, prefix: '{app}:jobs' }
      await discover(['a', 'b', 'c'])
      const { redis, calls } = fakeRedis({
        queues: {
          '{app}:jobs:a:': counters({ wait: 1, id: 1 }),
          '{app}:jobs:b:': counters({ wait: 2, id: 1 }),
          '{app}:jobs:c:': counters({ wait: 3, id: 1 }),
        },
        fail: (keys) =>
          keys.length > 1
            ? new Error("CROSSSLOT Keys in request don't hash to the same slot")
            : null,
      })
      await sampleQueueHistory({ connection, redis })
      expect((await storedRows())[0]?.waiting).toBe(6)
      expect(calls.scripts.map((keys) => keys.length)).toEqual([3, 1, 1, 1])
      setSystemTime(new Date(NOW + 5 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      expect(calls.scripts.slice(4).map((keys) => keys.length)).toEqual([1, 1, 1])
    })

    it('leaves out samples that ran out of time, and then asks for fewer queues', async () => {
      const names = Array.from({ length: 600 }, (_, index) => `q${String(index).padStart(4, '0')}`)
      await discover(names)
      const queues = Object.fromEntries(
        names.map((name) => [`bull:${name}:`, counters({ wait: 1, id: 1 })])
      )
      let slow = true
      let trips = 0
      const { redis, calls } = fakeRedis({
        queues,
        hang: () => {
          trips += 1
          // The clock passes the deadline while the third answer is awaited.
          if (slow && trips === 1) setSystemTime(new Date(Date.now() + 4_990))
          return slow && trips === 3
        },
      })
      const error = spyOn(console, 'error').mockImplementation(() => {})
      for (const minute of [0, 5]) {
        trips = 0
        setSystemTime(new Date(NOW + minute * MINUTE))
        await sampleQueueHistory({ connection, redis })
      }
      // A sample of 500 queues would make the totals dip.
      expect(await storedRows()).toHaveLength(0)
      error.mockRestore()

      slow = false
      calls.scripts.length = 0
      setSystemTime(new Date(NOW + 10 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      expect(calls.scripts.flat()).toHaveLength(400)
      expect((await storedRows())[0]).toMatchObject({
        queueCount: 600,
        sampledQueues: 400,
        sampledThrough: 'q0399',
      })
      expect((await read({ queueName: 'q0399' })).coverage.included).toBe(true)
      const skipped = await read({ queueName: 'q0400' })
      expect(skipped.coverage.included).toBe(false)
      expect(skipped.range.sampledBuckets).toBe(0)

      // Redis was quick, so all of them get another chance.
      setSystemTime(new Date(NOW + 15 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      expect((await storedRows()).map((row) => row.sampledQueues).sort()).toEqual([400, 600])
    })

    it('leaves out the whole sample when one part of it failed', async () => {
      const names = Array.from({ length: 30 }, (_, index) => `q${String(index).padStart(2, '0')}`)
      await discover(names)
      const { redis } = fakeRedis({
        queues: Object.fromEntries(
          names.map((name) => [`bull:${name}:`, counters({ wait: 1, id: 1 })])
        ),
        fail: (keys) => (keys.length < 25 ? new Error('BUSY Redis is busy') : null),
      })
      const error = spyOn(console, 'error').mockImplementation(() => {})
      await sampleQueueHistory({ connection, redis })
      expect(await storedRows()).toHaveLength(0)
      error.mockRestore()
    })

    it('says that nothing may be read instead of staying empty', async () => {
      await discover(['mail'])
      const queues: Counters = { 'bull:mail:': counters({ wait: 4, id: 10 }) }
      let refusal: string | null = null
      const { redis } = fakeRedis({ queues, fail: () => (refusal ? new Error(refusal) : null) })
      const error = spyOn(console, 'error').mockImplementation(() => {})
      const refusals = [
        "NOPERM User app has no permissions to run the 'evalsha' command",
        "ERR unknown command 'evalsha', with args beginning with:",
        "NOPERM No permissions to access a key used as argument 'bull:mail:'",
      ]
      for (const [index, message] of refusals.entries()) {
        refusal = message
        setSystemTime(new Date(NOW + index * 5 * MINUTE))
        await sampleQueueHistory({ connection, redis })
        for (const queueName of ['mail', undefined]) {
          const history = await read({ queueName })
          expect(history.latestSampleAt).not.toBeNull()
          expect(history.coverage).toMatchObject({ readable: false, included: true })
          expect(history.range.sampledBuckets).toBe(0)
        }
      }
      // The script runs, but every read in it is refused.
      refusal = null
      queues['bull:mail:'] = ''
      setSystemTime(new Date(NOW + 15 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      expect((await read()).coverage.readable).toBe(false)
      expect((await read()).range.sampledBuckets).toBe(0)

      queues['bull:mail:'] = counters({ wait: 4, id: 10 })
      setSystemTime(new Date(NOW + 20 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      const history = await read()
      expect(history.coverage.readable).toBe(true)
      expect(history.range.sampledBuckets).toBe(1)

      // The same holds for the hourly rows.
      setSystemTime(new Date(NOW + 60 * MINUTE))
      await maintainQueueHistory(14)
      const hours = await read({ queueName: 'mail', requestedMinutes: 2_880 })
      const known = hours.series.filter((point) => point.waiting !== null)
      expect(known.map((point) => point.waiting)).toEqual([4])
      error.mockRestore()
    })

    it('does not take a queue it may not read for an empty one', async () => {
      await discover(['mail', 'secret'])
      const queues: Counters = { 'bull:mail:': counters({ id: 10 }) }
      const { redis } = fakeRedis({
        queues,
        fail: (keys) =>
          keys.includes('bull:secret:')
            ? new Error("NOPERM No permissions to access a key used as argument 'bull:secret:'")
            : null,
      })
      await sampleQueueHistory({ connection, redis })
      setSystemTime(new Date(NOW + 5 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      const history = await read()
      expect(history.uncountedQueues).toBe(1)
      expect(history.coverage).toMatchObject({ queueCount: 2, sampledQueues: 1 })
      expect(history.series.at(-1)).toMatchObject({ waiting: 0, completedPerMinute: null })
      expect((await read({ queueName: 'secret' })).range.sampledBuckets).toBe(0)
      expect((await read({ queueName: 'mail' })).series.at(-1)?.completedPerMinute).toBe(0)
    })

    it('samples at most the limit, in byte order', async () => {
      const names = Array.from(
        { length: MAX_SAMPLED_QUEUES + 5 },
        (_, index) => `q${String(index).padStart(5, '0')}`
      )
      await discover(names)
      const { redis, calls } = fakeRedis({
        queues: Object.fromEntries(names.map((name) => [`bull:${name}:`, counters({ id: 1 })])),
      })
      await sampleQueueHistory({ connection, redis })
      expect(calls.scripts.flat()).toHaveLength(MAX_SAMPLED_QUEUES)
      const [row] = await storedRows()
      expect(row).toMatchObject({
        queueCount: MAX_SAMPLED_QUEUES + 5,
        sampledQueues: MAX_SAMPLED_QUEUES,
        // Idle queues take no space.
        queues: {},
      })
    })

    it('does not compare counters of another Redis, or after a long pause', async () => {
      await discover(['mail'])
      const queues: Counters = { 'bull:mail:': counters({ wait: 1, id: 100 }) }
      const { redis } = fakeRedis({ queues })
      await sampleQueueHistory({ connection, redis })
      setSystemTime(new Date(NOW + 5 * MINUTE))
      queues['bull:mail:'] = counters({ wait: 1, id: 9_000 })
      await sampleQueueHistory({
        connection: { ...connection, url: 'redis://other:6379/0' },
        redis,
      })
      setSystemTime(new Date(NOW + 40 * MINUTE))
      await sampleQueueHistory({ connection, redis })
      expect((await storedRows()).map((row) => row.added)).toEqual([null, null, null])
    })

    it('says how many queues could not be counted instead of adding zeros', async () => {
      await discover(['kept', 'removed'])
      const queues: Counters = {
        'bull:kept:': counters({ id: 10 }),
        'bull:removed:': counters({ id: 10 }),
      }
      const { redis } = fakeRedis({ queues })
      await sampleQueueHistory({ connection, redis })
      setSystemTime(new Date(NOW + 5 * MINUTE))
      queues['bull:removed:'] = counters({ id: 60 })
      await sampleQueueHistory({ connection, redis })
      let history = await read()
      expect(history.completed).toEqual({ status: 'unavailable', reason: 'untraceable' })
      expect(history.series.at(-1)).toMatchObject({ addedPerMinute: 10, completedPerMinute: null })
      expect((await read({ queueName: 'removed' })).completed).toEqual({
        status: 'unavailable',
        reason: 'untraceable',
      })

      setSystemTime(new Date(NOW + 10 * MINUTE))
      queues['bull:kept:'] = counters({ id: 15, kept: 5 })
      queues['bull:removed:'] = counters({ id: 70 })
      await sampleQueueHistory({ connection, redis })
      history = await read()
      expect(history.completed).toEqual({ status: 'partial', reason: 'untraceable' })
      expect(history.uncountedQueues).toBe(1)
      expect(history.series.at(-1)?.completedPerMinute).toBe(1)
    })

    it('does not dilute hourly rates with time in which a count was not known', async () => {
      const start = Date.parse('2026-11-20T09:00:00Z')
      await discover(['mail'])
      const queues: Counters = {}
      const { redis } = fakeRedis({ queues })
      for (let step = 0; step <= 13; step += 1) {
        setSystemTime(new Date(start + step * 5 * MINUTE))
        // 20 jobs a minute, kept in every second interval only.
        queues['bull:mail:'] = counters({ id: step * 100, kept: step % 2 === 0 ? 100 : 0 })
        await sampleQueueHistory({ connection, redis })
      }
      setSystemTime(new Date(NOW))
      await maintainQueueHistory(14)
      for (const queueName of ['mail', undefined]) {
        const { series, completed } = await read({ queueName, requestedMinutes: 2_880 })
        const hour = series.find((point) => point.capturedAt === new Date(start).toISOString())
        expect(hour).toMatchObject({ addedPerMinute: 20, completedPerMinute: 20 })
        expect(completed).toEqual({ status: 'partial', reason: 'untraceable' })
      }
    })

    it('writes nothing once the process no longer owns the background jobs', async () => {
      await discover(['mail'])
      const { redis, calls } = fakeRedis({ queues: { 'bull:mail:': counters({ id: 1 }) } })
      setBackgroundOwner({ isCurrent: () => false, fence: () => ({ epoch: 1 }) })
      await sampleQueueHistory({ connection, redis })
      expect(calls).toMatchObject({ roundTrips: 0, disconnects: 1 })
      expect(await storedRows()).toHaveLength(0)
    })

    it('can be turned off', () => {
      mutableEnv.DURABULL_QUEUE_HISTORY_ENABLED = false
      expect(isQueueHistoryDue(CONNECTION)).toBe(false)
    })

    it('spreads connections over the interval', () => {
      const boundaries = new Set<number>()
      for (let index = 0; index < 60; index += 1) {
        const slot = __queueHistorySamplerTestUtils.slotOf(`connection-${index}`, NOW)
        let minute = 0
        while (
          __queueHistorySamplerTestUtils.slotOf(`connection-${index}`, NOW + minute * MINUTE) ===
          slot
        )
          minute += 1
        boundaries.add(minute)
      }
      expect([...boundaries].sort()).toEqual([1, 2, 3, 4, 5])
    })
  })

  describe('reading', () => {
    /** Samples with 5 jobs a minute, `waiting` telling when they were taken. */
    async function seed(from: number, to: number, stepMs: number, waiting: (at: number) => number) {
      const key = queueHistoryKey('mail')
      const base = Math.floor(from / stepMs) * stepMs
      const rows = []
      for (let at = base; at < to; at += stepMs) {
        const hourly = stepMs === HOUR
        rows.push({
          connectionId: CONNECTION,
          resolutionMinutes: hourly ? 60 : 5,
          capturedAt: new Date(at),
          sampleCount: hourly ? 12 : 1,
          source: SOURCE,
          countedSeconds: hourly ? 3600 : 300,
          queueCount: 1,
          sampledQueues: 1,
          waiting: waiting(at),
          delayed: 0,
          active: 0,
          failed: 0,
          added: hourly ? 300 : 25,
          completed: hourly ? 300 : 25,
          failures: 0,
          addedSeconds: hourly ? 3600 : 300,
          completedSeconds: hourly ? 3600 : 300,
          failuresSeconds: hourly ? 3600 : 300,
          queues: { [key]: `${waiting(at)},,,,${hourly ? 300 : 25},${hourly ? 300 : 25}` },
        })
      }
      await (await getDb()).insert(queueHistory).values(rows)
    }

    it('answers a connection without samples with gaps only', async () => {
      const history = await read({ requestedMinutes: 1_440 })
      expect(history).toMatchObject({ latestSampleAt: null, collectionEnabled: true })
      expect(history.range.sampledBuckets).toBe(0)
      expect(history.series.every((point) => point.waiting === null)).toBe(true)
      expect(history.completed.status).toBe('unavailable')
    })

    it('stays within the point budget for every range', async () => {
      for (const requestedMinutes of [60, 361, 1_440, 10_080, 20_160, 43_200]) {
        for (const targetPoints of [30, 97, 300]) {
          const history = await read({ requestedMinutes, targetPoints })
          expect(history.series.length).toBeLessThanOrEqual(targetPoints)
          expect(history.series.length).toBeGreaterThan(targetPoints === 30 ? 5 : 10)
        }
      }
    })

    it('joins hourly rows and the samples that have none yet without a seam', async () => {
      await discover(['mail'])
      await seed(NOW - 7 * DAY, NOW - 2 * HOUR, HOUR, () => 1)
      await seed(NOW - 26 * HOUR, NOW, 5 * MINUTE, () => 2)
      const history = await read({ queueName: 'mail', requestedMinutes: 10_080 })
      expect(history.range.bucketMinutes).toBe(60)
      expect(history.series.slice(1).every((point) => point.addedPerMinute === 5)).toBe(true)
      expect(history.series.slice(1).every((point) => point.completedPerMinute === 5)).toBe(true)
      expect(history.series.at(-1)?.waiting).toBe(2)
      expect(history.series[5]?.waiting).toBe(1)
    })

    it('compares with the same weekdays when the plan reaches that far', async () => {
      await discover(['mail'])
      await seed(NOW - 14 * DAY, NOW, HOUR, (at) => (at >= NOW - 7 * DAY - HOUR ? 20 : 10))
      const week = await read({
        queueName: 'mail',
        requestedMinutes: 10_080,
        targetPoints: 100,
        compare: true,
        visibleDays: 14,
      })
      if (!week.previous.available || !week.previous.series) throw new Error('comparison missing')
      expect(week.previous.offsetDays).toBe(7)
      expect(week.previous.series.map((point) => point.capturedAt)).toEqual(
        week.series.map((point) => point.capturedAt)
      )
      expect(week.series[10]?.waiting).toBe(20)
      expect(week.previous.series[10]?.waiting).toBe(10)

      const day = await read({ requestedMinutes: 1_440, compare: true, visibleDays: 14 })
      expect(day.range.bucketMinutes).toBe(60)
      expect(day.previous.available).toBe(true)
    })

    it('explains why a comparison is not possible', async () => {
      const compare = (requestedMinutes: number, visibleDays: number | null, retentionDays = 30) =>
        read({ requestedMinutes, visibleDays, retentionDays, compare: true }).then(
          (history) => history.previous
        )
      expect(await compare(1_440, 1)).toMatchObject({ reason: 'plan', requiredDays: 8 })
      expect(await compare(20_160, 14)).toMatchObject({ reason: 'plan', requiredDays: 28 })
      expect(await compare(20_160, 30)).toMatchObject({ available: true, offsetDays: 14 })
      expect(await compare(43_200, null)).toMatchObject({ reason: 'range' })
      expect(await compare(1_440, null, 3)).toMatchObject({ reason: 'retention' })
      // Without being asked, only whether a comparison is possible.
      expect((await read()).previous).toMatchObject({ available: true, series: null })
    })

    it('shows time before a queue was discovered as a gap, not as idle', async () => {
      await discover(['late'], new Date(NOW - 30 * MINUTE))
      await seed(NOW - HOUR, NOW, 5 * MINUTE, () => 1)
      const { series } = await read({ queueName: 'late' })
      expect(series[0]?.waiting).toBeNull()
      expect(series.at(-1)?.waiting).toBe(0)
      const unknown = await read({ queueName: 'never seen' })
      expect(unknown.range.sampledBuckets).toBe(0)
    })

    it('never reads rows from before the window of the plan', async () => {
      await discover(['mail'])
      await seed(NOW - 3 * DAY, NOW, HOUR, (at) => (at < NOW - 2 * DAY ? 99 : 1))
      const points = spyOn(queueHistoryRepository, 'findQueuePoints')
      for (const targetPoints of [30, 300]) {
        const { series } = await read({
          queueName: 'mail',
          requestedMinutes: 2_880,
          targetPoints,
        })
        expect(series.every((point) => (point.waiting ?? 0) < 99)).toBe(true)
        expect(series[0]?.waiting).toBe(1)
      }
      for (const [range] of points.mock.calls) {
        expect(range.from.getTime()).toBeGreaterThanOrEqual(NOW - 2 * DAY)
      }
      points.mockRestore()
    })

    it('tells a lasting gap from the one after a start', async () => {
      await discover(['mail'])
      await seed(NOW - HOUR, NOW, 5 * MINUTE, () => 1)
      const db = await getDb()
      const change = (minutesAgo: number, value: string) =>
        db
          .update(queueHistory)
          .set({ queues: { [queueHistoryKey('mail')]: value } })
          .where(eq(queueHistory.capturedAt, new Date(NOW - minutesAgo * MINUTE)))
      await change(60, '1,,,,,,,,300,300,300,a')
      expect((await read({ queueName: 'mail' })).completed).toEqual({
        status: 'available',
        reason: null,
      })
      await change(30, '1,,,,25,,,,,300,,d')
      const history = await read({ queueName: 'mail' })
      expect(history.completed).toEqual({ status: 'partial', reason: 'untraceable' })
      expect(history.failed).toEqual({ status: 'available', reason: null })
      await change(30, '1,,,,25,20,,,,,,c')
      expect((await read({ queueName: 'mail' })).completed.reason).toBe('incomplete')
    })

    it('keeps the gap at the end once sampling has stopped', async () => {
      await seed(NOW - 2 * HOUR, NOW - HOUR, 5 * MINUTE, () => 1)
      const history = await read({ requestedMinutes: 180 })
      expect(history.range.to).toBe(new Date(NOW).toISOString())
      expect(history.series.at(-1)?.waiting).toBeNull()
    })

    it('replaces old samples by hourly rows and drops what is beyond the retention', async () => {
      await seed(NOW - 30 * HOUR, NOW, 5 * MINUTE, () => 3)
      await seed(NOW - 20 * DAY, NOW - 19 * DAY, HOUR, () => 3)
      await maintainQueueHistory(14)
      const rows = await storedRows()
      const samples = rows.filter((row) => row.resolutionMinutes === 5)
      const hourly = rows.filter((row) => row.resolutionMinutes === 60)
      expect(Math.min(...samples.map((row) => row.capturedAt.getTime()))).toBe(NOW - 27 * HOUR)
      // Also the first, partial hour, but not the current one, which is not finished.
      expect(hourly).toHaveLength(29 + 1)
      expect(Math.max(...hourly.map((row) => row.capturedAt.getTime()))).toBe(NOW - 90 * MINUTE)
      await maintainQueueHistory(14)
      expect(await storedRows()).toHaveLength(rows.length)
    })

    it('keeps samples while their hourly rows cannot be built', async () => {
      await seed(NOW - 30 * HOUR, NOW, 5 * MINUTE, () => 3)
      const before = (await storedRows()).length
      const error = spyOn(console, 'error').mockImplementation(() => {})
      const broken = spyOn(queueHistoryRepository, 'rollUp').mockRejectedValue(new Error('no'))
      await maintainQueueHistory(14)
      expect(await storedRows()).toHaveLength(before)
      broken.mockRestore()
      await maintainQueueHistory(14)
      expect((await storedRows()).some((row) => row.resolutionMinutes === 60)).toBe(true)
      error.mockRestore()
    })
  })
})
