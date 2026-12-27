/**
 * Drives the real monitor poll by poll for the rules about missing workers, backlogs and missed
 * schedules. Only Redis and the clock are fake; what is read from Redis is tested against a real
 * one in alert-signal-sample.redis.test.ts.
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
  spyOn,
} from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AlertRule,
  alertCheckCursorRepository,
  alertEventRepository,
  alertRuleRepository,
  alertRuleTypes,
  closeDb,
  getDb,
  organization,
  redisConnectionRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import type { AlertEvaluation, QueueSnapshot } from './alert-evaluator'
import {
  compactSignals,
  evaluateBacklog,
  evaluateScheduleMissed,
  evaluateWorkersMissing,
  type QueueSignals,
  type SignalHistory,
} from './alert-signals'
import * as redisModule from './redis'
import { RULE_TYPE_LABELS } from './slack/format'

const realRedisModule = { ...redisModule }
const ORG = 'alert-signals-org'
const MINUTE = 60_000
const START = Date.parse('2026-03-02T08:00:20.000Z')
const NAME = (queue: string, worker = '') =>
  `bull:${Buffer.from(queue).toString('base64')}${worker && `:w:${worker}`}`

/** What a Redis server with several queues would answer. */
class SimulatedServer {
  names: string[] = []
  clients = 10
  listError: Error | null = null
  commands = { info: 0, list: 0, signals: 0 }
  redisAhead = 0
  queues = new Map<string, SimulatedQueue>()

  info = async () => {
    this.commands.info += 1
    return `# Clients\r\nconnected_clients:${this.clients}\r\nmaxclients:10000\r\n`
  }
  client = async () => {
    this.commands.list += 1
    if (this.listError) throw this.listError
    return this.names.map((name, id) => `id=${id} addr=10.0.0.1:1 name=${name} age=1`).join('\n')
  }
}

class SimulatedQueue {
  waiting = 0
  prioritized = 0
  dueDelayed = 0
  finished = 0
  paused = false
  working = false
  added = 100
  unreadable = false
  unclear = 0
  limitedUntil = 0
  schedules: Array<{
    id: string
    dueAt: number
    stopped?: boolean
    ended?: boolean
    /** Its last run was removed, so only what the incident remembers shows that it stopped. */
    lastRunIsGone?: boolean
  }> = []
  deleted = false
  readonly opts = { prefix: 'bull' }
  readonly keys = { '': 'p:', meta: 'm', delayed: 'd', events: 'e', limiter: 'l' }

  constructor(
    readonly server: SimulatedServer,
    readonly name: string
  ) {}

  getJobCounts = async () => ({
    failed: 0,
    completed: this.finished,
    active: this.working ? 1 : 0,
    waiting: this.paused ? 0 : this.waiting,
    prioritized: this.prioritized,
    delayed: this.dueDelayed,
  })
  getMetrics = async () => ({ meta: { count: 0, prevTS: 0, prevCount: 0 }, data: [], count: 0 })

  client = Promise.resolve({
    defineCommand: () => {},
    exists: async () => (this.deleted ? 0 : 1),
    info: () => this.server.info(),
    client: () => this.server.client(),
    zcount: async () => this.dueDelayed,
    durabullQueueSignals: async (...args: Array<string | number>) => {
      this.server.commands.signals += 1
      if (this.unreadable) throw new Error('Connection is closed.')
      const at = Math.min(Number(args[6]), Date.now() + this.server.redisAhead)
      const grace = args[9] === '' ? null : Number(args[9])
      const past = this.schedules
        .filter((item) => grace !== null && at - item.dueAt >= grace)
        .sort((a, b) => b.dueAt - a.dueAt)
      const limit = Number(args[10])
      const seen = past.slice(0, limit)
      if (seen.length === limit) {
        seen.push(
          ...past
            .slice(limit)
            .filter((item) => args.slice(12, 12 + Number(args[11])).includes(item.id))
        )
      }
      const stopped = args.slice(12 + Number(args[11]))
      const isUnclear = (item: (typeof seen)[number]) =>
        item.lastRunIsGone === true && !stopped.includes(`${item.dueAt}:${item.id}`)
      const overdue = seen.filter((item) => !item.ended && !isUnclear(item))
      return [
        at,
        this.paused ? 1 : 0,
        this.working ? 1 : 0,
        this.added,
        this.limitedUntil > at ? this.limitedUntil : 0,
        Math.min(past.length, limit),
        this.unclear + seen.filter(isUnclear).length,
        overdue.flatMap(({ id, dueAt, stopped }) => [id, dueAt, stopped ? 1 : 0, dueAt]),
        this.paused ? 0 : this.waiting + this.prioritized + this.dueDelayed,
      ]
    },
  })
}

const mutableEnv = env as { DATABASE_URL?: string }
const original = {
  url: mutableEnv.DATABASE_URL,
  processUrl: process.env.DATABASE_URL,
  dir: process.env.DURABULL_PGLITE_DIR,
}
let directory = ''
let connectionId = ''
let server = new SimulatedServer()
let queue = new SimulatedQueue(server, 'orders')

async function setUp() {
  server = new SimulatedServer()
  queue = new SimulatedQueue(server, 'orders')
  server.queues.set('orders', queue)
  mock.module('./redis', () => ({
    ...realRedisModule,
    getQueue: async (_id: string, _url: string, name: string) => server.queues.get(name),
  }))
  const { __alertMonitorTestUtils } = await import('./alert-monitor')
  const { evaluateRule } = await import('./alert-evaluator')
  const { restoreHistory } = await import('./alert-history')
  const rules: AlertRule[] = []
  const log: Array<{ minute: number; rule: string; status: string }> = []
  let minute = 0

  const addRule = async (
    name: string,
    type: AlertRule['type'],
    config: Record<string, unknown>,
    queueName = 'orders',
    cooldownMinutes = 1
  ) => {
    setSystemTime(START + minute * MINUTE)
    const rule = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      queueName,
      name,
      type,
      config,
      cooldownMinutes,
    })
    rules.push(rule)
    return rule
  }
  const events = (rule: AlertRule) =>
    alertEventRepository.findByRule(rule.id, { offset: 0, limit: 50 })
  const poll = async () => {
    await __alertMonitorTestUtils.processConnection(connectionId, rules)
    for (const rule of rules) {
      const status = (await events(rule)).some((event) => event.status === 'firing')
        ? 'firing'
        : 'clear'
      const last = log.filter((entry) => entry.rule === rule.name).at(-1)
      if (status !== (last?.status ?? 'clear')) log.push({ minute, rule: rule.name, status })
    }
  }
  const run = async (minutes: number, before: () => void = () => {}, polling = true) => {
    for (let index = 0; index < minutes; index += 1) {
      minute += 1
      setSystemTime(START + minute * MINUTE)
      before()
      if (polling) await poll()
    }
  }
  const cursor = () => alertCheckCursorRepository.findByConnectionQueue(connectionId, 'orders')
  return { addRule, run, poll, log, rules, events, cursor, evaluateRule, restoreHistory }
}

setDefaultTimeout(60_000)

describe('rules about work that does not get done', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-alert-signals-'))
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

  describe('workers_missing', () => {
    const config = { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true }

    it('reports once that the workers are gone, and when one is back', async () => {
      const { addRule, run, log, rules, events } = await setUp()
      const rule = await addRule('workers', 'workers_missing', config)
      server.names = [NAME('orders'), NAME('orders', 'a')]
      queue.waiting = 3
      await run(30)
      expect(log).toEqual([])
      server.names = []
      await run(30)
      expect(log).toEqual([{ minute: 36, rule: 'workers', status: 'firing' }])
      expect((await events(rules[0] ?? rule))[0]).toMatchObject({
        summary: 'orders has had no worker for 5 min (3 jobs waiting, threshold: 5 min)',
        context: { workers: 0, waiting: 3, minutes: 5 },
      })
      server.names = [NAME('orders')]
      await run(5)
      expect(log.slice(1)).toEqual([{ minute: 61, rule: 'workers', status: 'clear' }])
    })

    it('stays silent while workers restart, again and again', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('workers', 'workers_missing', { ...config, onlyWhenWaiting: false })
      queue.waiting = 10
      for (let deploy = 0; deploy < 10; deploy += 1) {
        server.names = [NAME('orders')]
        await run(3)
        server.names = []
        await run(4)
      }
      expect(log).toEqual([])
    })

    it('ignores an empty or paused queue unless told otherwise', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      server.names = [NAME('orders')]
      await run(3)
      server.names = []
      queue.paused = true
      queue.waiting = 5
      queue.prioritized = 5
      await run(20)
      expect(log).toEqual([{ minute: 9, rule: 'always', status: 'firing' }])
      queue.paused = false
      await run(20)
      expect(log.slice(1)).toEqual([{ minute: 29, rule: 'waiting', status: 'firing' }])
    })

    it('notices jobs that only wait because nobody promotes them', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('workers', 'workers_missing', config)
      server.names = [NAME('orders')]
      await run(3)
      server.names = []
      queue.dueDelayed = 1
      await run(10)
      expect(log).toEqual([{ minute: 9, rule: 'workers', status: 'firing' }])
    })

    it('counts workers against a minimum, without those of other queues', async () => {
      const { addRule, run, log, events } = await setUp()
      const rule = await addRule('three', 'workers_missing', { ...config, minWorkers: 3 })
      const others = [NAME('orders-eu'), `other${NAME('orders')}`, `${NAME('orders')}:qe`, 'app']
      queue.waiting = 1
      server.names = [...others, NAME('orders'), NAME('orders', 'a'), NAME('orders', 'b:w:c')]
      await run(10)
      expect(log).toEqual([])
      server.names.pop()
      await run(10)
      expect(log).toEqual([{ minute: 16, rule: 'three', status: 'firing' }])
      expect((await events(rule))[0]?.summary).toBe(
        'orders has had fewer than 3 workers for 5 min (2 connected, 1 job waiting, threshold: 5 min)'
      )
    })

    it('never takes workers without a name for missing ones', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      // Busy, then idle for an hour, then busy with a backlog.
      await run(20, () => {
        queue.finished += 5
      })
      await run(60)
      queue.waiting = 50
      await run(20, () => {
        queue.finished += 1
      })
      await run(20, () => {
        queue.working = true
      })
      expect(log).toEqual([])
      // Now they are gone, and work waits.
      queue.working = false
      await run(10)
      expect(log.map(({ minute, status }) => [minute, status])).toEqual([
        [126, 'firing'],
        [126, 'firing'],
      ])
    })

    it('does not count time in which idle workers without a name may have been back', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      await run(1)
      queue.added += 5
      queue.waiting = 5
      await run(4)
      queue.paused = true
      await run(3)
      queue.paused = false
      await run(5)
      expect(log).toEqual([])
      await run(5)
      expect(log).toEqual([{ minute: 14, rule: 'always', status: 'firing' }])
    })

    it('stops trusting names when a queue moves to workers without them', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      server.names = [NAME('orders')]
      await run(5)
      server.names = []
      await run(5, () => {
        queue.finished += 1
      })
      await run(60)
      expect(log).toEqual([])
    })

    it('reports workers that died in the middle of their work', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      server.names = [NAME('orders')]
      await run(5, () => {
        queue.finished += 1
      })
      server.names = []
      // Jobs finished and locks held since the last poll, although the worker is gone by now.
      queue.finished += 1
      queue.working = true
      await run(1)
      queue.working = false
      await run(10)
      expect(log).toEqual([{ minute: 12, rule: 'always', status: 'firing' }])
    })

    it('fires for a queue whose workers were gone before the rule, if work waits', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      await run(30)
      expect(log).toEqual([])
      queue.waiting = 1
      queue.added += 1
      await run(10)
      expect(log.find((entry) => entry.rule === 'waiting')).toMatchObject({ status: 'firing' })
    })

    it('does not report queues that were given up with jobs in them', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      queue.waiting = 500
      await run(60)
      expect(log).toEqual([])
      // Someone adds a job after all, and nobody is there to process it.
      queue.added += 1
      await run(1)
      await run(10)
      expect(log).toHaveLength(2)
    })

    it.each([
      ['NOPERM User app has no permissions to run the client|list command', 'may not run'],
      ["ERR unknown command 'client'", 'does not list'],
    ])('neither fires nor resolves without CLIENT LIST: %s', async (message, reason) => {
      const { addRule, run, log, rules, cursor, evaluateRule, restoreHistory } = await setUp()
      await addRule('workers', 'workers_missing', config)
      queue.waiting = 1
      server.names = [NAME('orders')]
      await run(3)
      server.names = []
      await run(8)
      expect(log).toHaveLength(1)
      server.listError = Object.assign(new Error(message), { name: 'ReplyError' })
      server.names = [NAME('orders')]
      await run(20)
      expect(log).toHaveLength(1)
      const problem = message.startsWith('NOPERM') ? 'forbidden' : 'unsupported'
      const stored = (await cursor())?.lastMetricsSnapshot as { history?: unknown }
      const evaluation: AlertEvaluation = evaluateRule(
        rules[0] as AlertRule,
        {
          queueName: 'orders',
          connectionName: 'Redis',
          jobCounts: { failed: 0, waiting: 1, active: 0, completed: 0 },
          failedMetrics: { count: 0, dataPoints: [] },
          completedMetrics: { count: 0, dataPoints: [] },
          history: restoreHistory(stored.history) ?? undefined,
          signals: {
            at: Date.now(),
            paused: false,
            waiting: 1,
            working: false,
            added: 0,
            limitedUntil: 0,
            workers: { problem },
            schedules: null,
          },
        },
        null
      )
      expect(evaluation).toMatchObject({ triggered: false, available: false, needsSetup: true })
      expect(evaluation.summary).toContain(reason)
      server.listError = null
      await run(1)
      expect(log).toHaveLength(2)
    })

    it('does not list the clients of a very large server', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('workers', 'workers_missing', config)
      queue.waiting = 1
      server.clients = 2_001
      await run(10)
      expect(server.commands).toMatchObject({ info: 10, list: 0 })
      expect(log).toEqual([])
    })

    it('asks for the clients once per poll, however many queues need them', async () => {
      const { addRule, run } = await setUp()
      for (let index = 0; index < 12; index += 1) {
        const name = `queue-${index}`
        server.queues.set(name, new SimulatedQueue(server, name))
        await addRule(name, 'workers_missing', config, name)
      }
      await run(3)
      expect(server.commands).toEqual({ info: 0, list: 0, signals: 36 })
      // Only while jobs wait, or if a rule also cares about idle queues.
      for (const each of server.queues.values()) each.waiting = 1
      await run(3)
      expect(server.commands).toEqual({ info: 3, list: 3, signals: 72 })
      for (const each of server.queues.values()) each.waiting = 0
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false }, 'queue-3')
      await run(1)
      expect(server.commands).toEqual({ info: 4, list: 4, signals: 84 })
    })
  })

  describe('rate limited queues', () => {
    const config = { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true }
    const PERIOD = 15
    /** A worker that starts one job per period, `late` minutes after the last one is over. */
    const limitedWorker = (late = 0) => {
      let elapsed = 0
      return () => {
        elapsed += 1
        if (elapsed % (PERIOD + late) !== 1) return
        queue.finished += 1
        queue.limitedUntil = Date.now() - 30_000 + PERIOD * MINUTE
      }
    }

    it.each([
      0, 3,
    ])('does not take a waiting worker without a name for a missing one', async (late) => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      await addRule('always', 'workers_missing', { ...config, onlyWhenWaiting: false })
      queue.waiting = 50
      await run(120, limitedWorker(late))
      expect(log).toEqual([])
      // It dies. Once the limit is over, the time starts.
      queue.limitedUntil = Date.now() + 10 * MINUTE
      await run(14)
      expect(log).toEqual([])
      await run(3)
      expect(log.map((entry) => entry.status)).toEqual(['firing', 'firing'])
    })

    it('reports a visible worker that starts the first job of a period and dies', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      queue.waiting = 50
      server.names = [NAME('orders')]
      await run(5)
      server.names = []
      queue.finished += 1
      queue.limitedUntil = START + 24 * 60 * MINUTE
      await run(10)
      expect(log).toEqual([{ minute: 12, rule: 'waiting', status: 'firing' }])
    })

    it('does so too when the workers used to show their names', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      queue.waiting = 50
      server.names = [NAME('orders')]
      await run(5)
      server.names = []
      await run(1)
      await run(120, limitedWorker())
      expect(log).toEqual([])
    })

    it('still reports a worker that did show its name', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('waiting', 'workers_missing', config)
      queue.waiting = 50
      server.names = [NAME('orders')]
      queue.limitedUntil = START + 600 * MINUTE
      await run(5)
      server.names = []
      await run(10)
      expect(log).toEqual([{ minute: 11, rule: 'waiting', status: 'firing' }])
    })
  })

  describe('queues that seem to be abandoned', () => {
    const config = { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true }

    it('stay so when another rule starts to count more of their jobs', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', { graceMinutes: 5 })
      queue.dueDelayed = 5
      await run(5)
      await addRule('workers', 'workers_missing', config)
      await run(20)
      expect(log).toEqual([])
    })

    it('stay so when someone cleans up in them', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('workers', 'workers_missing', config)
      queue.waiting = 500
      await run(5)
      queue.waiting = 499
      await run(20)
      expect(log).toEqual([])
    })

    it('stay so when they are paused and resumed', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('workers', 'workers_missing', config)
      queue.waiting = 500
      await run(5)
      queue.paused = true
      await run(5)
      queue.paused = false
      await run(20)
      expect(log).toEqual([])
    })
  })

  it('remembers why workers cannot be counted until they can', async () => {
    const { addRule, run } = await setUp()
    const problem = (id = connectionId) =>
      alertCheckCursorRepository.findWorkerListProblem(id, new Date(Date.now() - 24 * 60 * MINUTE))
    server.queues.set('idle', new SimulatedQueue(server, 'idle'))
    await addRule('workers', 'workers_missing', { missingMinutes: 5 })
    await addRule('idle', 'workers_missing', { missingMinutes: 5 }, 'idle')
    for (const each of server.queues.values()) each.waiting = 1
    server.clients = 2_001
    await run(1)
    expect(await problem()).toBe('too_many')
    expect(await problem(crypto.randomUUID())).toBeNull()
    // Nothing waits, so nobody asks.
    for (const each of server.queues.values()) each.waiting = 0
    await run(5)
    expect(await problem()).toBe('too_many')
    // One queue is enough to find out that it works again.
    server.clients = 10
    queue.waiting = 1
    await run(1)
    expect(await problem()).toBeNull()
  })

  describe('backlog', () => {
    const config = { minWaiting: 100, backlogMinutes: 10 }

    it('counts every kind of waiting job, and needs the whole time', async () => {
      const { addRule, run, log, events } = await setUp()
      const rule = await addRule('backlog', 'backlog', config)
      queue.waiting = 40
      queue.prioritized = 40
      await run(30)
      expect(log).toEqual([])
      queue.dueDelayed = 20
      await run(9)
      // One dip starts the time again.
      queue.waiting = 39
      await run(1)
      queue.waiting = 40
      await run(10)
      expect(log).toEqual([])
      await run(10)
      expect(log).toEqual([{ minute: 51, rule: 'backlog', status: 'firing' }])
      expect((await events(rule))[0]?.summary).toBe(
        'orders has had at least 100 jobs waiting for 10 min (100 now, threshold: 10 min)'
      )
      queue.prioritized = 0
      await run(2)
      expect(log.slice(1)).toEqual([{ minute: 61, rule: 'backlog', status: 'clear' }])
    })

    it('misses no job that is promoted while the queue is read', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('backlog', 'backlog', { minWaiting: 1, backlogMinutes: 10 })
      const getJobCounts = queue.getJobCounts
      queue.getJobCounts = async () => {
        const counts = await getJobCounts()
        queue.waiting += queue.dueDelayed
        queue.dueDelayed = 0
        return counts
      }
      let minute = 0
      await run(40, () => {
        minute += 1
        // One job after the other comes due, and waits until the next one does.
        if (minute % 4 === 1) [queue.waiting, queue.dueDelayed] = [0, 1]
      })
      expect(log).toEqual([{ minute: 11, rule: 'backlog', status: 'firing' }])
    })

    it('ignores a paused queue and gives it the full time afterwards', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('backlog', 'backlog', config)
      queue.waiting = 500
      queue.prioritized = 500
      queue.paused = true
      await run(60)
      queue.paused = false
      await run(10)
      expect(log).toEqual([])
      await run(1)
      expect(log).toEqual([{ minute: 71, rule: 'backlog', status: 'firing' }])
    })

    it('keeps time across a deploy, but not across a longer gap', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('backlog', 'backlog', config)
      queue.waiting = 5
      await run(5)
      queue.waiting = 200
      await run(5)
      await run(3, () => {}, false)
      await run(3)
      expect(log).toEqual([{ minute: 16, rule: 'backlog', status: 'firing' }])
      // Still true after an outage: not resolved, although the time starts again.
      await run(60, () => {}, false)
      await run(20)
      expect(log).toHaveLength(1)
      queue.waiting = 0
      await run(1)
      expect(log).toHaveLength(2)
      queue.waiting = 200
      await run(5)
      await run(60, () => {}, false)
      await run(5)
      expect(log).toHaveLength(2)
    })

    it('neither fires nor resolves while Redis does not answer', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('backlog', 'backlog', config)
      queue.waiting = 200
      await run(11)
      expect(log).toHaveLength(1)
      queue.unreadable = true
      queue.waiting = 0
      await run(30)
      expect(log).toHaveLength(1)
      queue.unreadable = false
      await run(1)
      expect(log).toHaveLength(2)
    })

    it('keeps rules with different limits on one queue apart', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('100 for 10', 'backlog', config)
      await addRule('100 for 3', 'backlog', { minWaiting: 100, backlogMinutes: 3 })
      await addRule('300 for 3', 'backlog', { minWaiting: 300, backlogMinutes: 3 })
      queue.waiting = 200
      await run(20)
      expect(log).toEqual([
        { minute: 4, rule: '100 for 3', status: 'firing' },
        { minute: 11, rule: '100 for 10', status: 'firing' },
      ])
    })
  })

  describe('schedule_missed', () => {
    const config = { graceMinutes: 10 }

    it('reports a run that nobody starts, and the start of it', async () => {
      const { addRule, run, log, events } = await setUp()
      const rule = await addRule('schedules', 'schedule_missed', config)
      const dueAt = START + 30 * MINUTE
      queue.schedules = [{ id: 'nightly-report', dueAt }]
      await run(60)
      expect(log).toEqual([{ minute: 40, rule: 'schedules', status: 'firing' }])
      expect((await events(rule))[0]).toMatchObject({
        summary:
          'Scheduled job "nightly-report" in orders has not started: due 2026-03-02 08:30 UTC, 10 min ago (grace: 10 min)',
        context: { schedulerId: 'nightly-report', missedSchedules: 1 },
      })
      // A worker starts it, and BullMQ plans the run after it.
      queue.schedules = [{ id: 'nightly-report', dueAt: dueAt + 1440 * MINUTE }]
      await run(3)
      expect(log).toHaveLength(2)
    })

    it.each(['deleted', 'moved'])('resolves when the schedule is %s', async (change) => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', config)
      queue.schedules = [{ id: 'a', dueAt: START }]
      await run(20)
      expect(log).toHaveLength(1)
      queue.schedules = change === 'deleted' ? [] : [{ id: 'a', dueAt: START + 90 * MINUTE }]
      await run(20)
      expect(log).toHaveLength(2)
    })

    it('expects nothing of a paused queue, and gives it time after it resumes', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', config)
      queue.schedules = [{ id: 'a', dueAt: START + MINUTE }]
      queue.paused = true
      await run(120)
      queue.paused = false
      await run(10)
      expect(log).toEqual([])
      await run(5)
      expect(log).toEqual([{ minute: 131, rule: 'schedules', status: 'firing' }])
    })

    it('waits a little after an outage of its own, in case the queue was just resumed', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', { graceMinutes: 600 })
      queue.schedules = [{ id: 'a', dueAt: START - 700 * MINUTE }]
      await run(5)
      expect(log).toEqual([])
      await run(5)
      expect(log).toEqual([{ minute: 6, rule: 'schedules', status: 'firing' }])
      await run(60, () => {}, false)
      await run(3)
      expect(log).toHaveLength(1)
    })

    it('trusts the earlier clock, so a wrong one cannot make a run late', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', config)
      server.redisAhead = -30 * MINUTE
      queue.schedules = [{ id: 'a', dueAt: START }]
      await run(39)
      expect(log).toEqual([])
      await run(1)
      expect(log).toHaveLength(1)
    })

    it('keeps the incident of a stopped schedule whose last run is removed', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', { graceMinutes: 5 })
      const broken = { id: 'broken', dueAt: START, stopped: true, lastRunIsGone: false }
      const other = { ...broken, id: 'other', lastRunIsGone: true }
      queue.schedules = [other]
      await run(20)
      expect(log).toEqual([])
      queue.schedules.push(broken)
      await run(1)
      expect(log).toHaveLength(1)
      broken.lastRunIsGone = true
      await run(30)
      expect(log).toHaveLength(1)
      // It runs again, and later loses another run that nobody saw stop.
      broken.dueAt += 24 * 60 * MINUTE
      await run(1)
      expect(log).toHaveLength(2)
      await run(24 * 60)
      expect(log).toHaveLength(2)
    })

    it('leaves the old schedules of an unused queue alone', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('schedule', 'schedule_missed', { graceMinutes: 5 })
      queue.schedules = [{ id: 'forgotten', dueAt: START - 30 * 24 * 60 * MINUTE }]
      await run(20)
      expect(log).toEqual([])
      queue.schedules.push({ id: 'recent', dueAt: START - 60 * MINUTE })
      await run(1)
      expect(log).toHaveLength(1)
    })

    describe('while others are late already', () => {
      const HOUR = 60 * MINUTE
      const dead = (id: string) => ({ id, dueAt: START - 100 * 24 * HOUR, stopped: true })
      /** Newest first. */
      const told = async ({ events }: Awaited<ReturnType<typeof setUp>>, rule: AlertRule) =>
        (await events(rule)).filter((event) => event.status !== 'suppressed')

      it.each([1, 30])('reports a missed run next to %d that ended long ago', async (count) => {
        const test = await setUp()
        const rule = await test.addRule('schedules', 'schedule_missed', config, 'orders', 600)
        queue.schedules = Array.from({ length: count }, (_, index) => dead(`old-${index}`))
        await test.run(5)
        queue.added += 1
        await test.run(10)
        expect(await told(test, rule)).toHaveLength(1)
        queue.schedules.push({ id: 'hourly', dueAt: START + 30 * MINUTE })
        await test.run(60)
        const events = await told(test, rule)
        expect(events).toMatchObject([
          { status: 'firing', context: { schedulerId: 'hourly', missedSchedules: count + 1 } },
          { status: 'resolved', linearResolutionReason: 'replaced' },
        ])
        expect(events[0]?.summary).toStartWith('Scheduled job "hourly" in orders has not started')
        // It recovers; the others are still late, and known.
        queue.schedules.pop()
        await test.run(60)
        expect(await told(test, rule)).toHaveLength(2)
      })

      it('sends one message about many that go late together', async () => {
        const test = await setUp()
        const rule = await test.addRule('schedules', 'schedule_missed', config)
        queue.schedules = Array.from({ length: 200 }, (_, index) => ({
          id: `job-${index}`,
          dueAt: START + 5 * MINUTE,
        }))
        await test.run(60)
        expect(await told(test, rule)).toMatchObject([
          { status: 'firing', context: { missedSchedules: 200 } },
        ])
        // Even if they are due within a few minutes rather than at once, there is only one more.
        for (let index = 0; index < 200; index += 1) {
          queue.schedules.push({ id: `later-${index}`, dueAt: Date.now() + index * 1_000 })
        }
        await test.run(60)
        const events = await told(test, rule)
        expect(events.length).toBeLessThanOrEqual(3)
        expect(events[0]).toMatchObject({ status: 'firing', context: { missedSchedules: 400 } })
      })

      it('reports a schedule that recovers and fails again once a day', async () => {
        const test = await setUp()
        const rule = await test.addRule('schedules', 'schedule_missed', config)
        queue.schedules = [{ id: 'dead', dueAt: START }]
        await test.run(20)
        let minute = 0
        await test.run(480, () => {
          minute += 1
          // Every half hour a run starts 20 minutes late.
          if (minute % 30 === 1) queue.schedules[1] = { id: 'flaky', dueAt: Date.now() }
          if (minute % 30 === 21) queue.schedules.pop()
        })
        expect(await told(test, rule)).toHaveLength(2)
      })

      it('spreads the messages when one after the other goes late', async () => {
        const test = await setUp()
        const rule = await test.addRule('schedules', 'schedule_missed', config)
        await test.run(180, () => {
          const next = queue.schedules.length
          if (next < 60) queue.schedules.push({ id: `job-${next}`, dueAt: Date.now() })
        })
        const events = await told(test, rule)
        expect(events.length).toBeGreaterThan(4)
        expect(events.length).toBeLessThanOrEqual(8)
        expect(events[0]).toMatchObject({
          status: 'firing',
          context: { schedulerId: 'job-59', missedSchedules: 60 },
        })
      })

      it('does not hold back another schedule for the cooldown', async () => {
        const test = await setUp()
        const rule = await test.addRule('schedules', 'schedule_missed', config, 'orders', 600)
        const miss = async (id: string) => {
          queue.schedules = [{ id, dueAt: Date.now() }]
          await test.run(15)
          queue.schedules = []
          await test.run(5)
        }
        await miss('a')
        await miss('a')
        expect(await told(test, rule)).toHaveLength(1)
        await miss('b')
        expect(await told(test, rule)).toMatchObject([
          { context: { schedulerId: 'b' } },
          { context: { schedulerId: 'a' } },
        ])
      })

      it('loses nothing if the process stops between the two incidents', async () => {
        const test = await setUp()
        const rule = await test.addRule('schedules', 'schedule_missed', config, 'orders', 600)
        queue.schedules = [{ id: 'a', dueAt: START }]
        await test.run(20)
        queue.schedules.push({ id: 'b', dueAt: START + 15 * MINUTE })
        const createOrGetActive = alertEventRepository.createOrGetActive
        alertEventRepository.createOrGetActive = async () => {
          throw new Error('the process stopped here')
        }
        try {
          await test.run(5)
        } finally {
          alertEventRepository.createOrGetActive = createOrGetActive
        }
        expect(await told(test, rule)).toMatchObject([{ status: 'resolved' }])
        await test.run(1)
        expect(await told(test, rule)).toMatchObject([
          { status: 'firing', context: { schedulerId: 'b' } },
          { status: 'resolved' },
        ])
      })
    })

    describe('with very many schedules', () => {
      it('remembers all of those that recover and go late again', async () => {
        const { addRule, run, events } = await setUp()
        const rule = await addRule('schedules', 'schedule_missed', { graceMinutes: 10 })
        const dead = { id: 'dead', dueAt: START }
        queue.schedules = [dead]
        await run(15)
        let minute = 0
        await run(16 * 60, () => {
          const phase = minute % 120
          minute += 1
          if (phase === 0) {
            const dueAt = Date.now()
            const flaky = Array.from({ length: 60 }, (_, index) => ({
              id: `flaky-${index}`,
              dueAt,
            }))
            queue.schedules = [dead, ...flaky]
          } else if (phase === 30) queue.schedules = [dead]
        })
        const sent = (await events(rule)).filter((event) => event.status !== 'suppressed')
        expect(sent).toHaveLength(2)
      })

      it('ends an incident although hundreds of ended ones fill the sample', async () => {
        const { addRule, run, log } = await setUp()
        await addRule('schedules', 'schedule_missed', { graceMinutes: 10 })
        queue.schedules = [{ id: 'nightly', dueAt: START }]
        await run(15)
        expect(log).toHaveLength(1)
        for (let index = 0; index < 600; index += 1) {
          queue.schedules.push({ id: `ended-${index}`, dueAt: START + MINUTE, ended: true })
        }
        await run(30)
        expect(log).toHaveLength(1)
        queue.schedules.shift()
        await run(2)
        expect(log).toHaveLength(2)
      })

      it('keeps an incident while some of its schedules cannot be seen', async () => {
        const { addRule, run, log } = await setUp()
        await addRule('schedules', 'schedule_missed', { graceMinutes: 10 })
        const late = Array.from({ length: 60 }, (_, index) => ({
          id: `late-${index}`,
          dueAt: START + (60 - index) * 1_000,
        }))
        queue.schedules = [...late]
        await run(15)
        expect(log).toHaveLength(1)
        for (let index = 0; index < 600; index += 1) {
          queue.schedules.push({ id: `ended-${index}`, dueAt: START + 2 * MINUTE, ended: true })
        }
        await run(15)
        // The newest 50 are the ones that are followed.
        queue.schedules.splice(0, 50)
        await run(5)
        expect(log).toHaveLength(1)
        // With fewer ended ones, every schedule is seen again.
        queue.schedules.splice(0, 200)
        await run(5)
        expect(log).toHaveLength(2)
      })

      it('stores little while a message is held back', async () => {
        const { addRule, run, cursor, events } = await setUp()
        const rule = await addRule(
          'schedules',
          'schedule_missed',
          { graceMinutes: 10 },
          'orders',
          600
        )
        const late = () =>
          Array.from({ length: 500 }, (_, index) => ({
            id: `a-schedule-with-quite-a-long-name-${index}`,
            dueAt: START,
          }))
        queue.schedules = late()
        await run(15)
        queue.schedules = []
        await run(1)
        queue.schedules = late()
        await run(5)
        const [suppressed, sent] = await events(rule)
        expect(suppressed).toMatchObject({
          status: 'suppressed',
          context: { missedSchedules: 500, suppressedCount: 5 },
        })
        expect(JSON.stringify(sent?.context).length).toBeLessThan(8_000)
        expect(JSON.stringify((await cursor())?.lastMetricsSnapshot).length).toBeLessThan(5_000)
      })

      it('repeats an interrupted evaluation with the full number', async () => {
        const { addRule, run, poll, events } = await setUp()
        const rule = await addRule('schedules', 'schedule_missed', { graceMinutes: 10 })
        await run(9)
        queue.schedules = Array.from({ length: 300 }, (_, index) => ({
          id: `s${index}`,
          dueAt: START,
        }))
        const createOrGetActive = alertEventRepository.createOrGetActive
        alertEventRepository.createOrGetActive = async () => {
          throw new Error('the process stopped here')
        }
        try {
          await run(1)
        } finally {
          alertEventRepository.createOrGetActive = createOrGetActive
        }
        queue.schedules = []
        setSystemTime(Date.now() + 1_000)
        await poll()
        expect(await events(rule)).toMatchObject([
          { status: 'resolved', context: { missedSchedules: 300 } },
        ])
      })
    })

    it.each([
      'nul\0byte',
      `${'x'.repeat(98)}😀😀`,
    ])('stores schedule IDs that Postgres would refuse', async (id) => {
      const { addRule, run, log } = await setUp()
      await addRule('schedules', 'schedule_missed', { graceMinutes: 5 })
      await addRule('backlog', 'backlog', { minWaiting: 5, backlogMinutes: 5 })
      queue.schedules = [{ id, dueAt: START }]
      queue.waiting = 5
      await run(10)
      expect(log.map((entry) => entry.rule).sort()).toEqual(['backlog', 'schedules'])
    })

    it('goes on with the other queues if some always fail', async () => {
      const { addRule, run, log } = await setUp()
      const failing: string[] = []
      for (let index = 0; index < 20; index += 1) {
        const name = `q-${index}`
        const each = new SimulatedQueue(server, name)
        each.schedules = [{ id: name, dueAt: START }]
        server.queues.set(name, each)
        await addRule(name, 'schedule_missed', { graceMinutes: 5 }, name)
        if (index % 2 === 0) failing.push(name)
        if (index % 2 === 0) {
          each.getJobCounts = async () => {
            throw new Error('this queue is broken')
          }
        }
      }
      await run(8)
      expect(log).toHaveLength(20 - failing.length)
    })

    it('applies the grace period of each rule', async () => {
      const { addRule, run, log } = await setUp()
      await addRule('long', 'schedule_missed', { graceMinutes: 30 })
      await addRule('short', 'schedule_missed', { graceMinutes: 1 })
      await run(10)
      queue.schedules = [{ id: 'a', dueAt: START + 10 * MINUTE }]
      await run(40)
      expect(log).toEqual([
        { minute: 11, rule: 'short', status: 'firing' },
        { minute: 40, rule: 'long', status: 'firing' },
      ])
    })
  })

  it('opens one incident only, although no unique index covers the new types', async () => {
    const { addRule } = await setUp()
    const rule = await addRule('backlog', 'backlog', { minWaiting: 1, backlogMinutes: 1 })
    const input = {
      alertRuleId: rule.id,
      organizationId: ORG,
      connectionId,
      queueName: 'orders',
      type: rule.type,
      summary: 'Backlog',
      context: {},
      firedAt: new Date(),
    }
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        alertEventRepository.createOrGetActive(input, { expectedRule: rule })
      )
    )
    expect(results.filter((result) => result.created)).toHaveLength(1)
    expect(new Set(results.map((result) => result.event?.id)).size).toBe(1)
  })

  it('writes nothing for incidents that stay open, on any number of queues', async () => {
    const { addRule, run, log } = await setUp()
    for (let index = 0; index < 12; index += 1) {
      const name = `queue-${index}`
      const each = new SimulatedQueue(server, name)
      server.queues.set(name, each)
      each.waiting = 5
      each.schedules = [{ id: 'nightly', dueAt: START }]
      await addRule(`workers ${name}`, 'workers_missing', { missingMinutes: 5 }, name)
      await addRule(`backlog ${name}`, 'backlog', { minWaiting: 5, backlogMinutes: 5 }, name)
      await addRule(`schedule ${name}`, 'schedule_missed', { graceMinutes: 5 }, name)
    }
    await run(1)
    for (const each of server.queues.values()) each.added += 1
    await run(9)
    expect(log).toHaveLength(36)
    const upsert = spyOn(alertCheckCursorRepository, 'upsert')
    const recordQuiet = spyOn(alertCheckCursorRepository, 'recordQuiet')
    try {
      await run(10)
      expect(upsert).not.toHaveBeenCalled()
      // One statement for the whole connection.
      expect(recordQuiet).toHaveBeenCalledTimes(10)
    } finally {
      upsert.mockRestore()
      recordQuiet.mockRestore()
    }
    expect(log).toHaveLength(36)
  })

  it('repeats an interrupted evaluation from the stored sample', async () => {
    const { addRule, run, poll, log, cursor, events } = await setUp()
    const rule = await addRule('backlog', 'backlog', { minWaiting: 10, backlogMinutes: 5 })
    queue.waiting = 10
    await run(5)
    const createOrGetActive = alertEventRepository.createOrGetActive
    alertEventRepository.createOrGetActive = async () => {
      throw new Error('the process stopped here')
    }
    try {
      await run(1)
    } finally {
      alertEventRepository.createOrGetActive = createOrGetActive
    }
    expect((await cursor())?.lastMetricsSnapshot).toMatchObject({ evaluationApplied: false })
    queue.waiting = 0
    setSystemTime(Date.now() + 1_000)
    await poll()
    // The stored sample fired; the fresh one then resolved it.
    expect(await events(rule)).toMatchObject([{ status: 'resolved', context: { waiting: 10 } }])
    expect(log).toEqual([])
  })

  it('has a label for every rule type in messages', () => {
    expect(Object.keys(RULE_TYPE_LABELS).sort()).toEqual([...alertRuleTypes].sort())
  })

  it('leaves incidents of rule types it does not know alone', async () => {
    const { addRule, run, log, events } = await setUp()
    const rule = await addRule('future', 'from_a_newer_release' as AlertRule['type'], {})
    await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: ORG,
      connectionId,
      queueName: 'orders',
      type: rule.type,
      status: 'firing',
      summary: 'Opened by a newer release',
      context: {},
      firedAt: new Date(START),
    })
    await addRule('backlog', 'backlog', { minWaiting: 1, backlogMinutes: 2 })
    queue.waiting = 5
    await run(5)
    expect(log).toContainEqual({ minute: 3, rule: 'backlog', status: 'firing' })
    expect((await events(rule))[0]?.status).toBe('firing')
  })

  it('costs no extra command without such a rule, and one per queue with several', async () => {
    const { addRule, run, cursor } = await setUp()
    await addRule('failures', 'failure_threshold', { count: 5, windowMinutes: 5 })
    await run(5)
    expect(server.commands).toEqual({ info: 0, list: 0, signals: 0 })
    await addRule('backlog', 'backlog', { minWaiting: 1000, backlogMinutes: 5 })
    await addRule('schedules', 'schedule_missed', { graceMinutes: 5 })
    await run(5)
    expect(server.commands).toEqual({ info: 0, list: 0, signals: 5 })
    const stored = (await cursor())?.lastMetricsSnapshot as { history: { q: unknown } }
    expect(JSON.stringify(stored.history.q).length).toBeLessThan(100)
  })

  describe('says when waiting cannot help', () => {
    const at = START + 60 * MINUTE
    const base = { paused: false, waiting: 1, working: false, added: 0, limitedUntil: 0 }
    const history: SignalHistory = {
      conditions: {},
      named: 0,
      inUse: true,
      added: 0,
      waiting: 1,
      limitedUntil: 0,
      hidden: false,
      shown: false,
      listed: null,
    }
    const evaluate = (
      type: AlertRule['type'],
      signals: Partial<QueueSignals>,
      known: Partial<SignalHistory> = {}
    ) => {
      const snapshot = {
        queueName: 'orders',
        signals: { ...base, at, workers: null, schedules: null, ...signals },
        history: { signals: { ...history, ...known } },
      } as unknown as QueueSnapshot
      return type === 'workers_missing'
        ? evaluateWorkersMissing(
            { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: false },
            snapshot,
            at
          )
        : evaluateScheduleMissed({ graceMinutes: 5 }, snapshot, at)
    }

    it.each([
      ['forbidden', true],
      ['unsupported', true],
      ['too_many', true],
      ['failed', undefined],
    ] as const)('if the list of workers is %s', (problem, needsSetup) => {
      const evaluation = evaluate('workers_missing', { workers: { problem } })
      expect(evaluation.available).toBe(false)
      expect(evaluation.needsSetup).toBe(needsSetup)
    })

    it('if workers never show their name', () => {
      const workers = { count: 0 }
      expect(evaluate('workers_missing', { workers, working: true }).needsSetup).toBe(true)
      // They did a moment ago, so this may be over soon.
      const recent = evaluate('workers_missing', { workers, working: true }, { named: 1 })
      expect(recent.available).toBe(false)
      expect(recent.needsSetup).toBeUndefined()
      const idle = evaluate('workers_missing', { workers, waiting: 0 })
      expect(idle.summary).toStartWith('No job waits and no worker shows the name')
      expect(idle.needsSetup).toBeUndefined()
    })

    it.each([
      ['refuses a command', 'The Redis user is not allowed to run ZCOUNT.', true],
      ['does not answer', 'The request to Redis failed.', undefined],
    ])('if Redis %s', (_, reason, needsSetup) => {
      const snapshot = {
        queueName: 'orders',
        signals: null,
        signalsError: { reason, isRefused: needsSetup === true },
      } as unknown as QueueSnapshot
      for (const evaluation of [
        evaluateWorkersMissing(
          { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true },
          snapshot,
          at
        ),
        evaluateBacklog({ minWaiting: 1, backlogMinutes: 5 }, snapshot, at),
        evaluateScheduleMissed({ graceMinutes: 5 }, snapshot, at),
      ]) {
        expect(evaluation).toMatchObject({ triggered: false, available: false })
        expect(evaluation.summary).toBe(
          `Durabull could not read what this rule needs from Redis. ${reason}`
        )
        expect(evaluation.needsSetup).toBe(needsSetup)
      }
    })

    it('but not if a stored sample left out what a longer grace period needs', () => {
      const conditions = { run: { since: START, known: true } }
      const overdue = Array.from({ length: 300 }, (_, index) => {
        const time = at - (index < 299 ? 2 : 40) * MINUTE
        return { id: `s${index}`, dueAt: time, lateSince: time, state: 'waiting' as const }
      })
      const schedules = { overdue, truncated: false, unclear: 0 }
      expect(evaluate('schedule_missed', { schedules }, { conditions }).triggered).toBe(true)
      const stored = compactSignals({ ...base, at, workers: null, schedules })
      const replayed = evaluate('schedule_missed', stored, { conditions })
      expect(replayed).toMatchObject({ triggered: false, available: false })
      expect(replayed.needsSetup).toBeUndefined()
    })

    it('if too many finished schedules are in the way', () => {
      const conditions = { run: { since: START, known: true } }
      const schedules = { overdue: [], truncated: true, unclear: 0 }
      expect(evaluate('schedule_missed', { schedules }, { conditions })).toMatchObject({
        available: false,
        needsSetup: true,
      })
    })
  })
})
