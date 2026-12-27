/**
 * Drives the real monitor poll by poll over hours of simulated time, against a queue that keeps
 * its counts, metrics and events the way BullMQ does. Only Redis and the clock are fake.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
  setSystemTime,
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AlertRule,
  alertCheckCursorRepository,
  alertEventRepository,
  alertRuleRepository,
  closeDb,
  getDb,
  organization,
  redisConnectionRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { restoreHistory } from './alert-history'
import * as redisModule from './redis'
import { SimulatedQueue, type SimulatedQueueOptions } from './simulated-queue'

const realRedisModule = { ...redisModule }
const ORG = 'alert-windows-org'
const QUEUE = 'orders'
const MINUTE = 60_000
const START = Date.parse('2026-03-02T08:00:20.000Z')

const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_ALERT_POLL_INTERVAL_MS?: number
}
const original = {
  interval: mutableEnv.DURABULL_ALERT_POLL_INTERVAL_MS,
  url: mutableEnv.DATABASE_URL,
  processUrl: process.env.DATABASE_URL,
  dir: process.env.DURABULL_PGLITE_DIR,
}
let directory = ''
let connectionId = ''
let queue = new SimulatedQueue()

/** Polls happen every `interval` minutes, `offset` later than usual. */
async function setUp(
  options: SimulatedQueueOptions = {},
  { interval = 1, offset = 0 }: { interval?: number; offset?: number } = {}
) {
  mutableEnv.DURABULL_ALERT_POLL_INTERVAL_MS = interval * MINUTE
  queue = new SimulatedQueue(options)
  mock.module('./redis', () => ({ ...realRedisModule, getQueue: async () => queue }))
  const { __alertMonitorTestUtils } = await import('./alert-monitor')
  const rules: AlertRule[] = []
  const log: Array<{ minute: number; rule: string; status: string }> = []
  let minute = 0

  const addRule = async (
    name: string,
    type: AlertRule['type'],
    config: Record<string, number>,
    cooldownMinutes = 1
  ) => {
    setSystemTime(START + minute * MINUTE)
    const rule = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      queueName: QUEUE,
      name,
      type,
      config,
      cooldownMinutes,
    })
    rules.push(rule)
    return rule
  }
  const poll = async () => {
    await __alertMonitorTestUtils.processConnection(connectionId, rules)
    for (const rule of rules) {
      const events = await alertEventRepository.findByRule(rule.id, { offset: 0, limit: 50 })
      const status = events.some((event) => event.status === 'firing') ? 'firing' : 'clear'
      const last = log.filter((entry) => entry.rule === rule.name).at(-1)
      if (status !== (last?.status ?? 'clear')) log.push({ minute, rule: rule.name, status })
    }
  }
  /** `work` happens somewhere in the minute before each poll. */
  const run = async (
    minutes: number,
    work: (at: number, minute: number) => void = () => {},
    polling = true
  ) => {
    for (let index = 0; index < minutes; index += 1) {
      work(START + minute * MINUTE + 25_000, minute)
      minute += 1
      setSystemTime(START + offset + minute * MINUTE + ((minute * 137) % 400))
      if (polling && minute % interval === 0) await poll()
    }
  }
  return {
    addRule,
    run,
    poll,
    log,
    rules,
    minute: () => minute,
    cursor: () => alertCheckCursorRepository.findByConnectionQueue(connectionId, QUEUE),
  }
}

const complete =
  (count = 5) =>
  (at: number) =>
    queue.finish('completed', at, count)

const variants: Array<{ name: string; options: SimulatedQueueOptions }> = [
  { name: 'without metrics', options: {} },
  { name: 'with metrics', options: { metrics: true } },
  { name: 'without metrics, removing completed jobs', options: { removeOnComplete: true } },
  {
    name: 'with metrics, removing all jobs',
    options: { metrics: true, removeOnComplete: true, removeOnFail: true },
  },
]

// Each test is hundreds of polls.
setDefaultTimeout(60_000)

describe('alert rules over their whole window', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-alert-windows-'))
    process.env.DURABULL_PGLITE_DIR = directory
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    await closeDb()
    const now = new Date()
    const db = await getDb()
    await db
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: now, updatedAt: now })
    connectionId = (
      await redisConnectionRepository.create({
        name: 'Primary Redis',
        url: 'redis://localhost:6379/0',
        environment: 'development',
        isDefault: true,
        organizationId: ORG,
      })
    ).id
  })

  afterEach(async () => {
    setSystemTime()
    mutableEnv.DURABULL_ALERT_POLL_INTERVAL_MS = original.interval
    await alertCheckCursorRepository.deleteByConnection(connectionId)
    mock.module('./redis', () => realRedisModule)
  })

  afterAll(async () => {
    await closeDb()
    mutableEnv.DATABASE_URL = original.url
    if (original.processUrl !== undefined) process.env.DATABASE_URL = original.processUrl
    if (original.dir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = original.dir
    await rm(directory, { recursive: true, force: true })
  })

  describe.each(variants)('$name', ({ options }) => {
    it('reports a stall once after its time, and its end', async () => {
      const { addRule, run, log } = await setUp(options)
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 15 })
      queue.add(50, START)
      await run(60, complete())
      expect(log).toEqual([])
      await run(180, (at) => queue.add(1, at))
      expect(log).toEqual([{ minute: 75, rule: 'stalled', status: 'firing' }])
      await run(60, complete())
      expect(log.slice(1)).toEqual([{ minute: 241, rule: 'stalled', status: 'clear' }])
    })

    it('stays silent for hours while a backlog is worked off, and hardly asks for events', async () => {
      const { addRule, run, log } = await setUp(options)
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 15 })
      queue.add(50, START)
      // Something finishes every nine minutes only.
      await run(300, (at, minute) => minute % 9 === 0 && queue.finish('completed', at))
      expect(log).toEqual([])
      expect(queue.scans).toBeLessThanOrEqual(300 / 5)
    })

    it('adds up failures over the window', async () => {
      const { addRule, run, log } = await setUp(options)
      await addRule('failures', 'failure_threshold', { count: 10, windowMinutes: 15 })
      // Nine in any fifteen minutes, sixteen with the minute the window only touches.
      await run(120, (at, minute) => minute % 2 === 0 && queue.finish('failed', at))
      expect(log).toEqual([])
      await run(30)
      await run(60, (at) => queue.finish('failed', at, 4))
      expect(log).toEqual([{ minute: 153, rule: 'failures', status: 'firing' }])
      await run(40)
      expect(log).toHaveLength(2)
      expect(log[1]).toMatchObject({ status: 'clear' })
      expect(log[1]?.minute).toBeGreaterThanOrEqual(210 + 12)
      expect(log[1]?.minute).toBeLessThanOrEqual(210 + 16)
      expect(queue.scans).toBe(0)
    })

    it('takes the failure rate of the window only', async () => {
      const { addRule, run, log } = await setUp(options)
      await addRule('rate', 'failure_rate', { rate: 0.5, windowMinutes: 5, minSample: 20 })
      await run(90, (at) => {
        queue.finish('completed', at, 9)
        queue.finish('failed', at, 1)
      })
      expect(log).toEqual([])
      await run(60, (at) => queue.finish('failed', at, 10))
      // More than half of five to six minutes.
      expect(log).toHaveLength(1)
      expect(log[0]?.minute).toBeGreaterThanOrEqual(93)
      expect(log[0]?.minute).toBeLessThanOrEqual(94)
      await run(60, complete(10))
      expect(log).toHaveLength(2)
      expect(log[1]?.minute).toBeGreaterThanOrEqual(152)
      expect(log[1]?.minute).toBeLessThanOrEqual(154)
    })
  })

  it('evaluates rules with different windows on one queue independently', async () => {
    const { addRule, run, log } = await setUp({ removeOnComplete: true })
    await addRule('stalled 5', 'queue_stalled', { stalledMinutes: 5 })
    await addRule('stalled 60', 'queue_stalled', { stalledMinutes: 60 })
    await addRule('failures 5', 'failure_threshold', { count: 10, windowMinutes: 5 })
    await addRule('failures 240', 'failure_threshold', { count: 100, windowMinutes: 240 })
    await addRule('rate 30', 'failure_rate', { rate: 0.5, windowMinutes: 30, minSample: 10 })
    queue.add(10, START)
    await run(60, (at) => {
      queue.finish('completed', at, 2)
      queue.finish('failed', at)
    })
    await run(100)
    expect(log).toEqual([
      { minute: 66, rule: 'stalled 5', status: 'firing' },
      { minute: 121, rule: 'stalled 60', status: 'firing' },
    ])
    await run(60, (at) => queue.finish('failed', at))
    expect(log.slice(2)).toEqual([
      { minute: 161, rule: 'stalled 5', status: 'clear' },
      { minute: 161, rule: 'stalled 60', status: 'clear' },
      { minute: 170, rule: 'rate 30', status: 'firing' },
      { minute: 200, rule: 'failures 240', status: 'firing' },
    ])
  })

  describe('a queue that is not stalled', () => {
    const cases: Array<{ name: string; prepare: () => void }> = [
      {
        name: 'is paused, even with a job still running',
        prepare: () => {
          queue.paused = true
          queue.active = 1
        },
      },
      {
        name: 'waits for its rate limit',
        prepare: () => void Object.assign(queue, { limited: true }),
      },
      {
        name: 'has only delayed jobs or none',
        prepare: () => void Object.assign(queue, { waiting: 0 }),
      },
    ]
    it.each(cases)('$name', async ({ prepare }) => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      queue.add(5, START)
      await run(5, complete())
      prepare()
      await run(90)
      expect(log).toEqual([])
      // One cheap question per poll, to notice when it resumes.
      expect(queue.scans).toBeLessThanOrEqual(90)
    })

    it('resolves the incident once it is paused, and gives it the full time afterwards', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      queue.add(5, START)
      await run(5, complete())
      await run(20)
      queue.paused = true
      await run(30)
      queue.paused = false
      await run(20)
      expect(log).toEqual([
        { minute: 16, rule: 'stalled', status: 'firing' },
        { minute: 26, rule: 'stalled', status: 'clear' },
        { minute: 66, rule: 'stalled', status: 'firing' },
      ])
    })

    it('gets its full time after a rate limit, however long that held it up', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      queue.add(5, START)
      await run(1, complete())
      queue.limited = true
      await run(18)
      queue.limited = false
      await run(9)
      expect(log).toEqual([])
      await run(3)
      expect(log).toEqual([{ minute: 31, rule: 'stalled', status: 'firing' }])
    })

    it('has just received work after hours of nothing', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      queue.finish('completed', START)
      await run(120)
      queue.add(3, START + 120 * MINUTE + 30_000)
      await run(9)
      expect(log).toEqual([])
      await run(10)
      // The work itself has now waited ten minutes.
      expect(log).toEqual([{ minute: 131, rule: 'stalled', status: 'firing' }])
    })
  })

  it('treats one job that runs longer than the limit as a stall', async () => {
    const { addRule, run, log } = await setUp()
    await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
    await run(5, complete())
    queue.active = 1
    await run(30)
    expect(log).toEqual([{ minute: 16, rule: 'stalled', status: 'firing' }])
  })

  it('does not decide for a new rule before it has watched an old queue long enough', async () => {
    const { addRule, run, log } = await setUp()
    queue.kept = { completed: 90_000, failed: 5_000 }
    queue.emit('completed', START - 600 * MINUTE)
    queue.add(100, START - 500 * MINUTE)
    await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
    await addRule('failures', 'failure_threshold', { count: 1, windowMinutes: 60 })
    await addRule('rate', 'failure_rate', { rate: 0.01, windowMinutes: 60, minSample: 1 })
    await run(10)
    expect(log).toEqual([])
    await run(5)
    expect(log).toEqual([{ minute: 11, rule: 'stalled', status: 'firing' }])
  })

  it('uses metrics from before the rule, dated by the last finished job', async () => {
    const { addRule, run, log } = await setUp({ metrics: true })
    for (let index = 0; index < 60; index += 1)
      queue.finish('failed', START - (90 - index) * MINUTE)
    await addRule('last 15', 'failure_threshold', { count: 5, windowMinutes: 15 })
    await addRule('last 60', 'failure_threshold', { count: 25, windowMinutes: 60 })
    await run(1)
    // The newest point is half an hour old, so the short window is empty.
    expect(log).toEqual([{ minute: 1, rule: 'last 60', status: 'firing' }])
  })

  describe('totals that change for other reasons', () => {
    it('never fires when jobs are cleaned, retried or restored', async () => {
      const { addRule, run, log } = await setUp()
      queue.kept = { completed: 500, failed: 400 }
      await addRule('failures', 'failure_threshold', { count: 5, windowMinutes: 30 })
      await addRule('rate', 'failure_rate', { rate: 0.5, windowMinutes: 30, minSample: 5 })
      await run(5, complete())
      queue.kept.failed = 0
      await run(5, complete())
      queue.kept.completed = 0
      await run(5, complete())
      queue.finish('failed', START + 15 * MINUTE + 20_000, 2)
      await run(1)
      queue.kept.failed -= 2
      await run(20, complete())
      expect(log).toEqual([])
    })

    it('still counts failures while others are cleaned away, given metrics', async () => {
      const { addRule, run, log } = await setUp({ metrics: true })
      await addRule('failures', 'failure_threshold', { count: 10, windowMinutes: 15 })
      await run(10, (at) => {
        queue.finish('failed', at, 2)
        queue.kept.failed = 0
      })
      // Ten have failed at minute 5, but the oldest point of the metrics may hold older jobs.
      expect(log).toEqual([{ minute: 6, rule: 'failures', status: 'firing' }])
    })
  })

  describe('the edges of a window', () => {
    // Just after a poll, and around the full minute, where two polls can share one.
    const offsets = [0, -20_200]
    const cases = [
      { window: 1, count: 10, below: 9, enough: 10, clear: 81 },
      { window: 5, count: 15, below: 2, enough: 4, clear: 82 },
    ]
    for (const offset of offsets) {
      for (const { window, count, below, enough, clear } of cases) {
        for (const metrics of [false, true]) {
          it(`${count} in ${window} min, offset ${offset}, metrics ${metrics}`, async () => {
            const { addRule, run, log } = await setUp({ metrics }, { offset })
            await addRule('failures', 'failure_threshold', { count, windowMinutes: window })
            await run(60, (at) => queue.finish('failed', at + offset, below))
            expect(log).toEqual([])
            await run(20, (at) => queue.finish('failed', at + offset, enough))
            expect(log).toHaveLength(1)
            await run(20)
            expect(log.at(-1)).toMatchObject({ minute: clear, status: 'clear' })
          })
        }
      }
    }

    it('counts since the last poll if polls are further apart than the window', async () => {
      const { addRule, run, log } = await setUp({}, { interval: 5 })
      await addRule('one', 'failure_threshold', { count: 10, windowMinutes: 1 })
      await addRule('fifteen', 'failure_threshold', { count: 40, windowMinutes: 15 })
      await run(60, (at) => queue.finish('failed', at))
      expect(log).toEqual([])
      await run(30, (at) => queue.finish('failed', at, 3))
      expect(log.map(({ rule }) => rule).sort()).toEqual(['fifteen', 'one'])
      await run(60)
      expect(log).toHaveLength(4)
      expect(queue.scans).toBe(0)
    })
  })

  describe('a queue that keeps only its last failed jobs', () => {
    it.each([5, 50])('still counts its failures if it keeps %i', async (keepFailed) => {
      const { addRule, run, log } = await setUp({ keepFailed })
      queue.finish('failed', START - 5 * MINUTE, 200)
      queue.add(1, START)
      await addRule('failures', 'failure_threshold', { count: 40, windowMinutes: 15 })
      await run(30, (at) => queue.finish('failed', at, 2))
      expect(log).toEqual([])
      await run(60, (at) => queue.finish('failed', at, 12))
      expect(log).toHaveLength(1)
      expect(log[0]?.minute).toBeLessThanOrEqual(33)
      await run(20)
      expect(log).toHaveLength(2)
      expect(log[1]?.minute).toBeGreaterThanOrEqual(90 + 11)
    })

    it('does not call it healthy if the events do not tell either', async () => {
      const { addRule, run, log, cursor, rules } = await setUp({ keepFailed: 5, maxEvents: 4 })
      queue.finish('failed', START - 5 * MINUTE, 200)
      const rule = await addRule('failures', 'failure_threshold', { count: 100, windowMinutes: 15 })
      await run(30, (at) => queue.finish('failed', at, 12))
      expect(log).toHaveLength(0)
      expect(rules).toHaveLength(1)
      const { evaluateRule } = await import('./alert-evaluator')
      const { restoreHistory } = await import('./alert-history')
      const { readQueueSnapshot } = await import('./alert-queue-sample')
      const row = await cursor()
      const stored = (row?.lastMetricsSnapshot as { history: unknown }).history
      const snapshot = {
        ...(await readQueueSnapshot(queue as never, QUEUE, 'Redis')),
        history: restoreHistory(stored) ?? undefined,
      }
      expect(evaluateRule(rule, snapshot, null, row?.lastCheckedAt)).toMatchObject({
        triggered: false,
        available: false,
        summary: expect.stringContaining('last few failed jobs'),
      })
    })
  })

  describe('work that is not in the waiting list', () => {
    it('sees prioritized jobs', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      await run(5, complete())
      queue.prioritized = 4
      await run(20)
      expect(log).toEqual([{ minute: 16, rule: 'stalled', status: 'firing' }])
    })

    it('sees delayed jobs that nobody picks up when they are due', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      await run(5, complete())
      queue.delayed = [START + 30 * MINUTE]
      await run(80)
      expect(log).toEqual([{ minute: 40, rule: 'stalled', status: 'firing' }])
    })
  })

  it('relies on metrics if the queue keeps no events', async () => {
    const { addRule, run, log } = await setUp({ maxEvents: 0, metrics: true })
    await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
    queue.add(5, START)
    await run(30, (at, minute) => minute % 9 === 0 && queue.finish('completed', at))
    expect(log).toEqual([])
    await run(20)
    expect(log).toEqual([{ minute: 39, rule: 'stalled', status: 'firing' }])
  })

  it('leaves a stall undecided if there are neither events nor metrics', async () => {
    const { addRule, run, log } = await setUp({ maxEvents: 0, removeOnComplete: true })
    await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
    queue.add(5, START)
    await run(40, complete())
    expect(log).toEqual([])
  })

  it('leaves a failure rate undecided if there are neither events nor metrics', async () => {
    const { addRule, run, log } = await setUp({ maxEvents: 0, removeOnComplete: true })
    await addRule('rate', 'failure_rate', { rate: 0.5, windowMinutes: 5, minSample: 10 })
    await run(40, (at) => queue.finish('failed', at, 10))
    expect(log).toEqual([])
  })

  describe.each([
    { seconds: 5, metrics: false },
    { seconds: 5, metrics: true },
    { seconds: 30, metrics: false },
    { seconds: 30, metrics: true },
  ])('polls every $seconds s, metrics: $metrics', ({ seconds, metrics }) => {
    it.each([
      // Per minute, the window, and whether 10 failures per minute of the window are reached.
      [12, 1, true],
      [8, 1, false],
      [12, 5, true],
      [8, 5, false],
      [12, 15, true],
      [8, 15, false],
    ])('%i failures a minute, window of %i min', async (rate, windowMinutes, fires) => {
      const { addRule, poll, log } = await setUp({ metrics }, { interval: seconds / 60 })
      await addRule('failures', 'failure_threshold', { count: 10 * windowMinutes, windowMinutes })
      const end = (windowMinutes * 2 + 3) * 60
      let failed = 0
      for (let second = seconds; second <= end; second += seconds) {
        const now = START + second * 1_000
        while (((failed + 1) * 60) / rate <= second) {
          failed += 1
          queue.finish('failed', START + (failed * 60_000) / rate - 1)
        }
        // Polls are never exactly on time.
        setSystemTime(now + ((second * 137) % 300))
        await poll()
      }
      // Once, and it stays.
      expect(log.map(({ status }) => status)).toEqual(fires ? ['firing'] : [])
    })
  })

  it.each([
    [8, []],
    [12, ['firing']],
  ])('counts %i failures a minute the same while events are read every 5 s', async (rate, expected) => {
    const { addRule, poll, log } = await setUp({ removeOnComplete: true }, { interval: 5 / 60 })
    await addRule('failures', 'failure_threshold', { count: 10, windowMinutes: 1 })
    await addRule('rate', 'failure_rate', { rate: 0.4, windowMinutes: 15, minSample: 10 })
    let failed = 0
    for (let second = 5; second <= 25 * 60; second += 5) {
      while (((failed + 1) * 60) / rate <= second) {
        failed += 1
        queue.finish('failed', START + (failed * 60_000) / rate - 1)
        queue.finish('completed', START + (failed * 60_000) / rate - 1)
      }
      setSystemTime(START + second * 1_000 + ((second * 137) % 300))
      await poll()
    }
    expect(log.filter(({ rule }) => rule === 'failures').map(({ status }) => status)).toEqual(
      expected
    )
    const stored = (await alertCheckCursorRepository.findByConnectionQueue(connectionId, QUEUE))
      ?.lastMetricsSnapshot
    expect(queue.scans).toBeGreaterThan(100)
    expect(JSON.stringify(stored).length).toBeLessThan(1_200)
  })

  describe('an outage of the monitor longer than the window', () => {
    it.each([
      10_000, 0,
    ])('keeps the incident while failures go on, with %i events', async (maxEvents) => {
      const { addRule, run, log } = await setUp({ maxEvents })
      await addRule('failures', 'failure_threshold', { count: 10, windowMinutes: 15 })
      await run(20, (at) => queue.finish('failed', at))
      expect(log).toEqual([{ minute: 11, rule: 'failures', status: 'firing' }])
      await run(40, (at) => queue.finish('failed', at), false)
      await run(30, (at) => queue.finish('failed', at))
      expect(log).toHaveLength(1)
      await run(30)
      expect(log.slice(1)).toMatchObject([{ status: 'clear' }])
    })
  })

  describe('when the event stream is short', () => {
    it('confirms a stall beside a busy producer by reading on from poll to poll', async () => {
      const { addRule, run, log } = await setUp({ removeOnComplete: true, maxEvents: 300 })
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      queue.add(5, START)
      await run(20, complete())
      // 100 events a minute: the stream reaches back three minutes.
      await run(40, (at) => queue.add(100, at))
      expect(log).toHaveLength(1)
      expect(log[0]?.minute).toBeGreaterThanOrEqual(30)
      expect(log[0]?.minute).toBeLessThanOrEqual(39)
    })

    it('neither fires nor resolves while it cannot tell', async () => {
      const { addRule, run, log } = await setUp({ removeOnComplete: true, maxEvents: 300 })
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 10 })
      queue.add(5, START)
      await run(20, complete())
      // More than the whole stream in every minute, so finished jobs could have been missed.
      await run(40, (at) => queue.add(400, at))
      expect(log).toEqual([])
      await run(20)
      expect(log).toHaveLength(1)
      await run(20, (at) => queue.add(400, at))
      expect(log).toHaveLength(1)
      await run(2, complete())
      expect(log).toHaveLength(2)
    })

    it('does not report a failure rate it cannot know', async () => {
      const { addRule, run, log } = await setUp({ removeOnComplete: true, maxEvents: 100 })
      await addRule('rate', 'failure_rate', { rate: 0.2, windowMinutes: 15, minSample: 10 })
      await run(60, (at) => {
        queue.finish('failed', at, 5)
        queue.finish('completed', at, 95)
      })
      expect(log).toEqual([])
    })
  })

  describe('interruptions', () => {
    it('survives deploys and outages without false alarms or early all-clears', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 30 })
      await addRule('failures', 'failure_threshold', { count: 20, windowMinutes: 15 })
      queue.add(10, START)
      await run(10, complete())
      // Two failures a minute while nobody looks: more than 20, but not within 15 minutes.
      await run(40, (at) => queue.finish('failed', at), false)
      await run(20)
      expect(log).toEqual([])
      await run(3, () => {}, false)
      await run(60)
      expect(log).toEqual([{ minute: 81, rule: 'stalled', status: 'firing' }])
      await run(20, () => {}, false)
      await run(20)
      expect(log).toHaveLength(1)
    })

    it('continues from rows of the previous release, and leaves rows it can read', async () => {
      const { addRule, run, log, cursor, rules } = await setUp()
      const rule = await addRule('failures', 'failure_threshold', { count: 10, windowMinutes: 15 })
      await alertEventRepository.create({
        alertRuleId: rule.id,
        organizationId: ORG,
        connectionId,
        queueName: QUEUE,
        type: rule.type,
        status: 'firing',
        summary: 'Opened by the previous release',
        context: {},
        firedAt: new Date(START),
      })
      queue.kept.failed = 700
      await alertCheckCursorRepository.recordQuiet(connectionId, [
        {
          queueName: QUEUE,
          lastCheckedAt: new Date(START),
          observationToken: 'previous-release',
          lastFailedCount: 700,
          lastCompletedCount: 0,
        },
      ])
      await run(14, (at) => queue.finish('failed', at, 1))
      expect(rules).toHaveLength(1)
      expect(log).toEqual([{ minute: 1, rule: 'failures', status: 'firing' }])
      expect(await cursor()).toMatchObject({
        lastFailedCount: 714,
        lastMetricsSnapshot: { kind: 'queue', evaluationApplied: true },
      })
      await run(20)
      expect(log.at(-1)).toMatchObject({ status: 'clear' })
      expect(log.at(-1)?.minute).toBeGreaterThanOrEqual(19)
    })

    it('ignores a clock that is set back', async () => {
      const { addRule, run, poll, log, cursor } = await setUp()
      await addRule('failures', 'failure_threshold', { count: 10, windowMinutes: 15 })
      await addRule('stalled', 'queue_stalled', { stalledMinutes: 15 })
      queue.add(1, START)
      await run(10, (at) => queue.finish('completed', at))
      const before = await cursor()
      setSystemTime(START - 60 * MINUTE)
      queue.finish('failed', START, 5)
      await poll()
      expect((await cursor())?.lastMetricsSnapshot).toEqual(before?.lastMetricsSnapshot)
      await run(1)
      expect(log).toEqual([])
    })
  })

  it('counts every job once from poll to poll, also beside a rule that reads more', async () => {
    const { addRule, poll, cursor } = await setUp({ removeOnComplete: true })
    await addRule('rate', 'failure_rate', { rate: 0.5, windowMinutes: 60, minSample: 1 })
    await addRule('backlog', 'backlog', { minWaiting: 1, backlogMinutes: 5 })
    // One job per millisecond, during the polls as well.
    let now = START
    let finished = 0
    const pass = (ms: number) => {
      for (let left = ms; left > 0; left -= 1) {
        now += 1
        queue.finish('completed', now)
        finished += 1
      }
      setSystemTime(now)
    }
    queue.emit('added', START - 100 * MINUTE)
    const client = await queue.client
    // The time between the reading of our clock and that of Redis differs from call to call.
    let latency = 0
    const scan = client.durabullScanQueueEvents
    client.durabullScanQueueEvents = async (...args) => {
      pass(latency)
      return scan(...args)
    }
    await poll()
    // With these, the rate depends on the completed jobs, so every poll asks for the events.
    queue.finish('failed', START + 1_000, 5_000)
    for (const delay of [0, 40, 0, 0, 40, 0, 20, 5]) {
      now += MINUTE
      pass(30)
      latency = delay
      await poll()
    }
    // The events of the last millisecond are left to the next poll.
    latency = 0
    now += MINUTE
    setSystemTime(now)
    await poll()
    const stored = (await cursor())?.lastMetricsSnapshot as { history?: unknown } | null
    const buckets = restoreHistory(stored?.history)?.buckets ?? []
    expect(queue.scans).toBeGreaterThanOrEqual(9)
    expect(buckets.reduce((total, { completed }) => total + completed, 0)).toBe(finished)
  })
})
