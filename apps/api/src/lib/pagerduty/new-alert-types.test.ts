import {
  afterAll,
  beforeAll,
  beforeEach,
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
  alertDestinationRepository,
  alertEventRepository,
  alertRuleRepository,
  closeDb,
  getDb,
  organization,
  redisConnectionRepository,
  redisDiscoveredQueueRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import * as signalSampleModule from '../alert-signal-sample'
import type { QueueSignals } from '../alert-signals'
import * as redisModule from '../redis'
import * as clientModule from './client'

const realRedis = { ...redisModule }
const realSignalSample = { ...signalSampleModule }
const realClient = { ...clientModule }
const ORG = 'pagerduty-signals-org'
const MINUTE = 60_000
const START = Date.parse('2026-03-02T08:00:20.000Z')
const mutableEnv = env as Record<string, unknown>
const original = {
  env: { ...mutableEnv },
  dir: process.env.DURABULL_PGLITE_DIR,
  databaseUrl: process.env.DATABASE_URL,
}

type Sent = clientModule.PagerDutyEvent
const sent: Sent[] = []
const triggers = () => sent.filter((event) => event.event_action === 'trigger')
/** Deduplication keys that are open at PagerDuty. */
const open = () => {
  const keys = new Set<string>()
  for (const { event_action, dedup_key } of sent) {
    if (event_action === 'trigger') keys.add(dedup_key)
    else keys.delete(dedup_key)
  }
  return [...keys]
}

let directory = ''
let connectionId = ''
let destinationId = ''
let now = START
let schedules: Array<{ id: string; dueAt: number }> = []
let rules: AlertRule[] = []
let queueExists = true

const signalsOf = (): QueueSignals => ({
  at: now,
  paused: false,
  waiting: 40,
  working: false,
  // Producers go on, so the queue counts as used.
  added: Math.floor((now - START) / MINUTE),
  limitedUntil: 0,
  workers: { count: 0 },
  schedules: {
    overdue: schedules
      .filter(({ dueAt }) => dueAt < now)
      .map(({ id, dueAt }) => ({ id, dueAt, lateSince: dueAt, state: 'waiting' as const })),
    truncated: false,
    unclear: 0,
  },
})

const addRule = async (
  type: AlertRule['type'],
  config: Record<string, unknown>,
  queueName: string | null = 'orders'
) => {
  rules.push(
    await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      queueName,
      name: type,
      type,
      config,
      cooldownMinutes: 1,
      notificationChannels: [{ type: 'destination', destinationId }],
    })
  )
}

async function run(minutes: number) {
  const { __alertMonitorTestUtils: monitor } = await import('../alert-monitor')
  const { syncLinearIssuesForResolvedEvents } = await import('../alert-resolution')
  for (let index = 0; index < minutes; index += 1) {
    now += MINUTE
    setSystemTime(now)
    await monitor.processConnection(connectionId, rules)
    await syncLinearIssuesForResolvedEvents(
      await alertEventRepository.findPendingLinearResolutionSync(50)
    )
  }
}

setDefaultTimeout(60_000)

describe('PagerDuty for rules about work that does not get done', () => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-pagerduty-signals-'))
    process.env.DURABULL_PGLITE_DIR = directory
    delete process.env.DATABASE_URL
    Object.assign(mutableEnv, {
      DATABASE_URL: undefined,
      DURABULL_REDIS_URL_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
      DURABULL_SECRET_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    })
    mock.module('../redis', () => ({
      ...realRedis,
      getRedis: async () => ({ exists: async () => (queueExists ? 1 : 0) }),
      getQueue: async () => ({
        getJobCounts: async () => ({
          failed: 0,
          completed: 0,
          active: 0,
          waiting: 40,
          prioritized: 0,
          delayed: 0,
        }),
        getMetrics: async () => ({
          meta: { count: 0, prevTS: 0, prevCount: 0 },
          data: [],
          count: 0,
        }),
      }),
    }))
    mock.module('../alert-signal-sample', () => ({
      ...realSignalSample,
      readQueueSignals: async () => ({ signals: signalsOf() }),
    }))
    mock.module('./client', () => ({
      ...realClient,
      sendPagerDutyEvent: async (_target: unknown, event: Sent) => {
        sent.push(event)
        return { httpStatus: 202, durationMs: 1 }
      },
    }))
    await closeDb()
    const createdAt = new Date(START)
    await (await getDb())
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt, updatedAt: createdAt })
    connectionId = (
      await redisConnectionRepository.create({
        name: 'Primary Redis',
        url: 'redis://localhost:6379/0',
        organizationId: ORG,
      })
    ).id
    destinationId = (
      await alertDestinationRepository.create({
        organizationId: ORG,
        name: 'On call',
        type: 'pagerduty',
        signingSecret: 'a1B2'.repeat(8),
        config: { region: 'eu' },
      })
    ).id
  })

  beforeEach(() => {
    now += 60 * MINUTE
    setSystemTime(now)
    rules = []
    sent.length = 0
    schedules = []
  })

  afterAll(async () => {
    setSystemTime()
    mock.module('../redis', () => realRedis)
    mock.module('../alert-signal-sample', () => realSignalSample)
    mock.module('./client', () => realClient)
    await closeDb()
    Object.assign(mutableEnv, original.env)
    if (original.databaseUrl !== undefined) process.env.DATABASE_URL = original.databaseUrl
    if (original.dir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = original.dir
    await rm(directory, { recursive: true, force: true })
  })

  it('pages once for each kind, with its numbers', async () => {
    await addRule('workers_missing', { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: true })
    await addRule('backlog', { minWaiting: 10, backlogMinutes: 5 })
    await addRule('schedule_missed', { graceMinutes: 5 })
    schedules = [{ id: 'redis://user:hunter2@cache.internal:6379', dueAt: now }]
    await run(20)
    expect(JSON.stringify(sent)).not.toContain('hunter2')
    const pages = Object.fromEntries(triggers().map((event) => [event.payload.class, event]))
    expect(triggers()).toHaveLength(3)
    expect(pages.workers_missing).toMatchObject({
      links: [{ text: 'Open the alert in Durabull' }, { text: 'Open the queue in Durabull' }],
      payload: {
        severity: 'critical',
        component: 'orders',
        custom_details: { queue: 'orders', workers: 0, waiting: 40, minWorkers: 1 },
      },
    })
    expect(pages.backlog?.payload).toMatchObject({
      severity: 'error',
      custom_details: { waiting: 40, minWaiting: 10 },
    })
    expect(pages.schedule_missed?.payload).toMatchObject({
      severity: 'error',
      custom_details: { missedSchedules: 1, graceMinutes: 5 },
    })
    for (const event of triggers()) expect(event.payload.summary).toStartWith('[Primary Redis] ')
  })

  it('moves the page on when another schedule misses its run', async () => {
    await addRule('schedule_missed', { graceMinutes: 5 })
    schedules = [{ id: 'daily', dueAt: now }]
    await run(20)
    expect(triggers()).toHaveLength(1)
    const [first] = open()
    schedules.push({ id: 'hourly', dueAt: now })
    await run(20)
    expect(triggers()).toHaveLength(2)
    expect(open()).toHaveLength(1)
    expect(open()).not.toContain(first)
    expect(triggers()[1]?.payload.summary).toContain('"hourly"')
    schedules = []
    await run(5)
    expect(open()).toEqual([])
  })
  it('closes the page of a queue that was deleted', async () => {
    await redisDiscoveredQueueRepository.syncConnectionSnapshot(
      connectionId,
      ['orders'],
      new Date()
    )
    const settings = { minWorkers: 1, missingMinutes: 5, onlyWhenWaiting: false }
    await addRule('workers_missing', settings, null)
    await run(10)
    expect(open()).toHaveLength(1)
    await redisDiscoveredQueueRepository.syncConnectionSnapshot(connectionId, [], new Date())
    await run(2)
    expect(open()).toHaveLength(1)
    queueExists = false
    try {
      await run(2)
    } finally {
      queueExists = true
    }
    expect(open()).toEqual([])
    const id = (triggers()[0]?.dedup_key ?? '').replace('durabull-', '')
    expect(await alertEventRepository.findById(id, ORG)).toMatchObject({
      status: 'resolved',
      linearResolutionReason: 'queue_not_found',
    })
  })
})
