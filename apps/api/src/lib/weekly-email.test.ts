import { afterAll, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  alertEvent,
  alertRule,
  closeDb,
  eq,
  getDb,
  member,
  organization,
  queueHistory,
  queueHistoryKey,
  redisConnection,
  redisDiscoveredQueue,
  user,
  weeklyEmailDelivery,
  weeklyEmailRepository,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { and, gte, inArray, lt } from 'drizzle-orm'
import * as entitlements from '../billing/entitlements'

let planDays: number | null = null
mock.module('../billing/entitlements', () => ({
  ...entitlements,
  getVisibleHistoryDays: async () => planDays,
}))

const { setBackgroundOwner, stopBackgroundWork } = await import('./background-tasks')
const {
  __weeklyEmailTestUtils,
  EMAILS_PER_TICK,
  isWeeklyEmailEnabled,
  ORGANIZATIONS_PER_TICK,
  runWeeklyEmailTick,
  weekToReport,
} = await import('./weekly-email')
const { buildWeeklyReport, formatWeek } = await import('./weekly-email-report')
const { createUnsubscribeToken, readUnsubscribeToken } = await import('./weekly-email-token')
const { __redisHealthCleanupTestUtils } = await import('./redis-health-cleanup')
const { createApiApp } = await import('../app')

const mutableEnv = env as {
  -readonly [K in keyof typeof env]?: (typeof env)[K]
}
const originalEnv = { ...env }
const originalDir = process.env.DURABULL_PGLITE_DIR
const HOUR = 3_600_000
const DAY = 24 * HOUR
const WEEK = new Date('2026-12-14T00:00:00Z')
const MONDAY = Date.parse('2026-12-21T08:00:00Z')
let directory = ''

type Message = Parameters<NonNullable<Parameters<typeof runWeeklyEmailTick>[0]>['send'] & object>[0]
let outbox: Message[] = []
const send = async (message: Message) => {
  outbox.push(message)
  return 'sent' as const
}
const tick = (options: Parameters<typeof runWeeklyEmailTick>[0] = {}) =>
  runWeeklyEmailTick({ now: MONDAY, pauseMs: 0, send, ...options })

const connectionOf = (index: number) => `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`

interface Seed {
  people?: string[]
  /** Entry per hour of the week, or null for no history. */
  hourly?: string | null
  before?: string | null
}

async function addOrganization(index: number, seed: Seed = {}) {
  const { people = [`owner-${index}`], hourly = ',,,,10,9,1', before = null } = seed
  const db = await getDb()
  const id = `org-${String(index).padStart(3, '0')}`
  const connectionId = connectionOf(index)
  await db.insert(organization).values({ id, name: `Org ${index}`, slug: id })
  for (const person of people) {
    await db
      .insert(user)
      .values({ id: person, name: person, email: `${person}@example.com`, emailVerified: true })
      .onConflictDoNothing()
    await db
      .insert(member)
      .values({ id: `${id}-${person}`, organizationId: id, userId: person, role: 'owner' })
  }
  await db
    .insert(redisConnection)
    .values({ id: connectionId, name: 'Main', url: 'unused', organizationId: id })
  await db.insert(redisDiscoveredQueue).values({ connectionId, name: 'mail/a b' })
  const hours = (from: number, value: string) =>
    Array.from({ length: 168 }, (_, hour) => row(connectionId, new Date(from + hour * HOUR), value))
  if (before !== null) await db.insert(queueHistory).values(hours(WEEK.getTime() - 7 * DAY, before))
  if (hourly !== null) await db.insert(queueHistory).values(hours(WEEK.getTime(), hourly))
  return { id, connectionId, name: `Org ${index}`, slug: id }
}

function row(connectionId: string, capturedAt: Date, value: string, resolutionMinutes = 60) {
  return {
    connectionId,
    resolutionMinutes,
    capturedAt,
    source: 'here',
    sampleCount: resolutionMinutes / 5,
    countedSeconds: resolutionMinutes * 60,
    queueCount: 1,
    sampledQueues: 1,
    waiting: 0,
    delayed: 0,
    active: 0,
    failed: 0,
    queues: value === '' ? {} : { [queueHistoryKey('mail/a b')]: value },
  }
}

/** A second connection of the organization, with these hours of the week and of the one before. */
async function addConnection(
  organizationId: string,
  index: number,
  weeks: { hourly?: string; before?: string }
) {
  const db = await getDb()
  const connectionId = connectionOf(index)
  await db
    .insert(redisConnection)
    .values({ id: connectionId, name: `Extra ${index}`, url: 'unused', organizationId })
  for (const [start, value] of [
    [WEEK.getTime(), weeks.hourly],
    [WEEK.getTime() - 7 * DAY, weeks.before],
  ] as const) {
    if (value === undefined) continue
    await db
      .insert(queueHistory)
      .values(
        Array.from({ length: 168 }, (_, hour) =>
          row(connectionId, new Date(start + hour * HOUR), value)
        )
      )
  }
}

/** Got an email the week before, so this week the others come first. */
async function servedBefore(organizationId: string, userId: string) {
  const db = await getDb()
  const weekStart = new Date(WEEK.getTime() - 7 * DAY)
  await db.insert(weeklyEmailDelivery).values({ organizationId, userId, weekStart, status: 'sent' })
}

async function addIncident(organizationId: string, connectionId: string, firedAt = WEEK) {
  const db = await getDb()
  const [rule] = await db
    .insert(alertRule)
    .values({
      organizationId,
      connectionId,
      name: 'r',
      type: 'job_failed',
      config: {},
      notificationChannels: [],
    })
    .returning()
  await db.insert(alertEvent).values({
    alertRuleId: rule?.id ?? '',
    organizationId,
    connectionId,
    queueName: 'mail/a b',
    type: 'job_failed',
    summary: 's',
    firedAt,
  })
}

const report = (organizationSeed: Awaited<ReturnType<typeof addOrganization>>, now = MONDAY) =>
  buildWeeklyReport(organizationSeed, WEEK, new Date(now))

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-weekly-'))
  process.env.DURABULL_PGLITE_DIR = directory
  mutableEnv.DATABASE_URL = undefined
  await closeDb()
})

beforeEach(async () => {
  const db = await getDb()
  await db.delete(organization)
  await db.delete(user)
  Object.assign(mutableEnv, {
    DURABULL_WEEKLY_EMAIL_ENABLED: true,
    RESEND_API_KEY: 'test',
    BETTER_AUTH_SECRET: 'secret-for-tests',
    DURABULL_AUTHLESS: undefined,
    DURABULL_QUEUE_HISTORY_ENABLED: undefined,
    DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK: undefined,
    APP_BASE_URL: 'https://app.example/',
  })
  planDays = null
  outbox = []
  setBackgroundOwner(null)
  __weeklyEmailTestUtils.reset()
})

afterAll(async () => {
  Object.assign(mutableEnv, originalEnv)
  await closeDb()
  if (originalDir === undefined) delete process.env.DURABULL_PGLITE_DIR
  else process.env.DURABULL_PGLITE_DIR = originalDir
  await rm(directory, { recursive: true, force: true })
})

describe('when', () => {
  it('is Monday from 08:00 to 20:00 UTC, about the week that just ended', () => {
    const at = (text: string) => weekToReport(Date.parse(text))?.toISOString() ?? null
    expect(at('2026-12-21T07:59:59Z')).toBeNull()
    expect(at('2026-12-21T08:00:00Z')).toBe('2026-12-14T00:00:00.000Z')
    expect(at('2026-12-21T19:59:59Z')).toBe('2026-12-14T00:00:00.000Z')
    expect(at('2026-12-21T20:00:00Z')).toBeNull()
    expect(at('2026-12-23T10:00:00Z')).toBeNull()
    // Around a daylight saving change in Europe, weeks still have 168 hours.
    expect(at('2026-10-26T08:00:00Z')).toBe('2026-10-19T00:00:00.000Z')
  })

  it('names the week, also across months and years', () => {
    expect(formatWeek(WEEK)).toBe('December 14 – 20, 2026 (UTC)')
    expect(formatWeek(new Date('2026-11-30T00:00:00Z'))).toBe(
      'November 30 – December 6, 2026 (UTC)'
    )
    expect(formatWeek(new Date('2026-12-28T00:00:00Z'))).toBe(
      'December 28, 2026 – January 3, 2027 (UTC)'
    )
  })
})

describe('whether', () => {
  it('sends nothing unless switched on, with an email provider and accounts', async () => {
    await addOrganization(1)
    for (const missing of [
      { DURABULL_WEEKLY_EMAIL_ENABLED: undefined },
      { DURABULL_WEEKLY_EMAIL_ENABLED: false },
      { RESEND_API_KEY: undefined },
      { BETTER_AUTH_SECRET: undefined },
      { DURABULL_AUTHLESS: true },
      { DURABULL_QUEUE_HISTORY_ENABLED: false },
      { DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK: 0 },
    ]) {
      const before = { ...env }
      Object.assign(mutableEnv, missing)
      expect(isWeeklyEmailEnabled()).toBe(false)
      expect(await tick()).toBe(0)
      Object.assign(mutableEnv, before)
    }
    expect(outbox).toEqual([])
    expect(await tick()).toBe(1)
  })

  it('leaves out weeks that passed while the server was down', async () => {
    await addOrganization(1)
    expect(await tick({ now: MONDAY + 7 * DAY })).toBe(0)
    expect(await tick({ now: MONDAY + DAY })).toBe(0)
    expect(outbox).toEqual([])
  })
})

describe('sending', () => {
  it('sends once per person and organization, across restarts and processes', async () => {
    await addOrganization(1, { people: ['sam', 'kim'] })
    await addOrganization(2, { people: ['sam'] })
    expect(await tick()).toBe(3)
    expect(await tick({ now: MONDAY + 60_000 })).toBe(0)
    __weeklyEmailTestUtils.reset()
    expect(await tick({ now: MONDAY + 2 * HOUR })).toBe(0)
    expect(outbox.map(({ to, organizationName }) => `${to} ${organizationName}`).sort()).toEqual([
      'kim@example.com Org 1',
      'sam@example.com Org 1',
      'sam@example.com Org 2',
    ])
  })

  it('does not repeat an email when the process died while sending', async () => {
    await addOrganization(1)
    await expect(
      tick({
        send: async () => {
          throw new Error('killed')
        },
      })
    ).rejects.toThrow('killed')
    __weeklyEmailTestUtils.reset()
    expect(await tick()).toBe(0)
  })

  it('works in small batches and picks up where it stopped', async () => {
    const people = Array.from({ length: EMAILS_PER_TICK + 5 }, (_, index) => `person-${index}`)
    await addOrganization(1, { people })
    await addOrganization(2)
    expect(await tick()).toBe(EMAILS_PER_TICK)
    expect(await tick()).toBe(6)
    expect(await tick()).toBe(0)
    expect(new Set(outbox.map(({ to }) => to)).size).toBe(EMAILS_PER_TICK + 6)
  })

  it('gets past many organizations without anything to say', async () => {
    for (let index = 1; index <= ORGANIZATIONS_PER_TICK; index += 1) {
      await addOrganization(index, { hourly: '' })
    }
    const last = await addOrganization(ORGANIZATIONS_PER_TICK + 1)
    await servedBefore(last.id, `owner-${ORGANIZATIONS_PER_TICK + 1}`)
    expect(await tick()).toBe(0)
    expect(await tick()).toBe(1)
  }, 60_000)

  it('does not let one organization with unreadable history hold up the others', async () => {
    await addOrganization(1, { hourly: ',,,,broken,,' })
    const second = await addOrganization(2)
    await servedBefore(second.id, 'owner-2')
    await expect(tick()).rejects.toThrow()
    expect(await tick()).toBe(1)
    expect(outbox.map(({ to }) => to)).toEqual(['owner-2@example.com'])
  })

  it('gives an email back that the provider did not take, and pauses', async () => {
    await addOrganization(1)
    expect(await tick({ send: async () => 'rate_limited' })).toBe(0)
    expect(await tick({ now: MONDAY + 2 * 60_000 })).toBe(1)
  })

  it('leaves the rest of a used-up quota to alerts', async () => {
    await addOrganization(1, { people: ['sam', 'kim'] })
    expect(await tick({ send: async () => 'quota_exceeded' })).toBe(0)
    expect(await tick({ now: MONDAY + HOUR })).toBe(0)
    expect(outbox).toEqual([])
  })

  it('does not retry an unclear failure, and waits before the next person', async () => {
    await addOrganization(1, { people: ['kim', 'sam'] })
    expect(await tick({ send: async () => 'failed' })).toBe(0)
    expect(await tick({ now: MONDAY + 60_000 })).toBe(0)
    expect(await tick({ now: MONDAY + 10 * 60_000 })).toBe(1)
    expect(outbox).toHaveLength(1)
    const db = await getDb()
    expect(
      (await db.select().from(weeklyEmailDelivery)).map(({ status }) => status).sort()
    ).toEqual(['failed', 'sent'])
  })

  it('never sends more than the weekly limit, whatever restarts, and says so once', async () => {
    mutableEnv.DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK = 3
    await addOrganization(1, { people: ['a', 'b'] })
    await addOrganization(2, { people: ['c', 'd'] })
    const log = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await tick()).toBe(3)
      expect(await tick({ now: MONDAY + 60_000 })).toBe(0)
      expect(await tick({ now: MONDAY + 120_000 })).toBe(0)
      expect(log.mock.calls.filter(([text]) => String(text).includes('limit'))).toHaveLength(1)
      __weeklyEmailTestUtils.reset()
      expect(await tick({ now: MONDAY + HOUR })).toBe(0)
    } finally {
      log.mockRestore()
    }
    expect(outbox).toHaveLength(3)
  })

  it('has a limit that leaves room in the smallest quota when none is set', async () => {
    for (const index of [1, 2, 3]) {
      const people = Array.from({ length: 20 }, (_, person) => `p-${index}-${person}`)
      await addOrganization(index, { people })
    }
    for (let minute = 0; minute < 6; minute += 1) await tick({ now: MONDAY + minute * 60_000 })
    expect(outbox).toHaveLength(50)
  })

  it('gives the emails of the next weeks to those who missed out', async () => {
    mutableEnv.DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK = 2
    const db = await getDb()
    for (const index of [1, 2, 3]) {
      const { connectionId } = await addOrganization(index, {
        people: [`x-${index}`, `y-${index}`],
      })
      for (const week of [1, 2]) {
        const at = new Date(WEEK.getTime() + week * 7 * DAY)
        await db.insert(queueHistory).values(row(connectionId, at, ',,,,10,9,1'))
      }
    }
    for (const week of [0, 1, 2]) {
      const now = MONDAY + week * 7 * DAY
      await tick({ now })
      await tick({ now: now + 60_000 })
    }
    expect(outbox).toHaveLength(6)
    expect(new Set(outbox.map(({ to }) => to)).size).toBe(6)
  })

  it('also takes turns among the admins of one organization', async () => {
    mutableEnv.DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK = 1
    const { connectionId } = await addOrganization(1, { people: ['kim', 'sam'] })
    const db = await getDb()
    const next = new Date(WEEK.getTime() + 7 * DAY)
    await db.insert(queueHistory).values(row(connectionId, next, ',,,,10,9,1'))
    await tick()
    await tick({ now: MONDAY + 7 * DAY })
    expect(outbox.map(({ to }) => to).sort()).toEqual(['kim@example.com', 'sam@example.com'])
  })

  it('waits longer each time the provider says it is too much', async () => {
    await addOrganization(1)
    const summarize = spyOn(weeklyEmailRepository, 'summarizeConnection')
    try {
      for (let minute = 0; minute < 60; minute += 1) {
        await tick({ now: MONDAY + minute * 60_000, send: async () => 'rate_limited' })
      }
      expect(summarize.mock.calls.length).toBeLessThanOrEqual(6)
    } finally {
      summarize.mockRestore()
    }
    expect(await tick({ now: MONDAY + 2 * HOUR })).toBe(1)
  })

  it('stops between two emails when the process shuts down', async () => {
    await addOrganization(1, { people: ['kim', 'sam'] })
    const stopping = async (message: Message) => {
      stopBackgroundWork()
      return send(message)
    }
    expect(await tick({ send: stopping })).toBe(1)
    setBackgroundOwner(null)
    expect(await tick()).toBe(1)
    expect(outbox).toHaveLength(2)
  })
})

describe('delivery records', () => {
  it('are deleted by the normal cleanup, also while the summary is off', async () => {
    mutableEnv.DURABULL_WEEKLY_EMAIL_ENABLED = undefined
    const { id } = await addOrganization(1)
    const db = await getDb()
    const daysAgo = (days: number) => new Date(Math.floor(Date.now() / DAY - days) * DAY)
    await db.insert(weeklyEmailDelivery).values([
      { organizationId: id, userId: 'owner-1', weekStart: daysAgo(62), status: 'sent' },
      { organizationId: id, userId: 'owner-1', weekStart: daysAgo(50), status: 'sent' },
    ])
    await __redisHealthCleanupTestUtils.runRedisHealthCleanup()
    const left = await db.select().from(weeklyEmailDelivery)
    expect(left.map(({ weekStart }) => weekStart)).toEqual([daysAgo(50)])
  })
})

describe('the numbers', () => {
  it('sum up the week and compare the failure rate', async () => {
    const seeded = await addOrganization(1, { hourly: ',,,,10,9,1,90', before: ',,,,10,8,2' })
    await addIncident(seeded.id, seeded.connectionId)
    const result = await report(seeded)
    expect(result).toMatchObject({
      subject: 'Org 1: 1,680 jobs processed last week, 1 incident',
      shortPeriod: null,
      processed: { count: 1_680, atLeast: false },
      failureRate: 0.1,
      previousFailureRate: 0.2,
      incidents: { opened: 1, resolved: 0, open: 1 },
      notes: [],
      analyticsUrl: 'https://app.example/org-001/analytics',
      settingsUrl: 'https://app.example/org-001/settings/notifications',
    })
    const url = `https://app.example/org-001/c/${seeded.connectionId}/queues/mail%2Fa%20b`
    expect(result?.worstQueues).toEqual([
      { name: 'mail/a b', connectionName: 'Main', url, failed: 168, failureRate: 0.1 },
    ])
    expect(result?.longestWait).toMatchObject({ state: 'known', seconds: 90, url })
  })

  it('are not known, never zero, when finished jobs could not be counted', async () => {
    const seeded = await addOrganization(1, { hourly: '3,,,,10,,,,,3600,3600,d' })
    const result = await report(seeded)
    expect(result).toMatchObject({
      processed: null,
      failureRate: null,
      nothingFinished: false,
      previousFailureRate: null,
      subject: 'Org 1: 0 incidents',
    })
    expect(result?.notes.join()).toContain('1 queue could not be fully counted')
  })

  it('say "at least" when a connection was recorded for part of the week', async () => {
    const seeded = await addOrganization(1, { hourly: null })
    const db = await getDb()
    await db.insert(queueHistory).values(row(seeded.connectionId, WEEK, ',,,,10,9,1'))
    const result = await report(seeded)
    expect(result?.processed).toEqual({ count: 10, atLeast: true })
    expect(result?.previousFailureRate).toBeNull()
    expect(result?.notes.join()).toContain('part of the time')
  })

  it('say "at least" when hours are missing, but not after ordinary restarts', async () => {
    const seeded = await addOrganization(1, { hourly: ',,,,10,10' })
    const db = await getDb()
    const lose = (hours: number[], countedSeconds: number) =>
      db
        .update(queueHistory)
        .set({ countedSeconds })
        .where(
          inArray(
            queueHistory.capturedAt,
            hours.map((hour) => new Date(WEEK.getTime() + hour * HOUR))
          )
        )
    // Six deploys, each without counts for five minutes.
    await lose([5, 30, 60, 90, 120, 150], 3_300)
    expect(await report(seeded)).toMatchObject({ processed: { atLeast: false }, notes: [] })

    await db
      .delete(queueHistory)
      .where(
        and(
          gte(queueHistory.capturedAt, new Date(WEEK.getTime() + 40 * HOUR)),
          lt(queueHistory.capturedAt, new Date(WEEK.getTime() + 48 * HOUR))
        )
      )
    const result = await report(seeded)
    expect(result?.processed).toEqual({ count: 1_600, atLeast: true })
    expect(result?.notes.join()).toContain('part of the time')
  })

  it('say "at least" when samples are there but the time between them was not counted', async () => {
    const seeded = await addOrganization(1, { hourly: ',,,,10,10' })
    const db = await getDb()
    await db
      .update(queueHistory)
      .set({ countedSeconds: 0 })
      .where(lt(queueHistory.capturedAt, new Date(WEEK.getTime() + 2 * HOUR)))
    expect((await report(seeded))?.processed?.atLeast).toBe(true)
  })

  it('say "at least" when a queue could not be counted or read for a few hours', async () => {
    const seeded = await addOrganization(1, { hourly: ',,,,10,10' })
    const db = await getDb()
    const firstHours = lt(queueHistory.capturedAt, new Date(WEEK.getTime() + 3 * HOUR))
    const queues = { [queueHistoryKey('mail/a b')]: ',,,,10,,,,,3600,3600,d' }
    await db.update(queueHistory).set({ queues }).where(firstHours)
    expect((await report(seeded))?.processed).toEqual({ count: 1_650, atLeast: true })

    await db.update(queueHistory).set({ queues: {}, sampledQueues: 0 }).where(firstHours)
    expect((await report(seeded))?.processed).toEqual({ count: 1_650, atLeast: true })
  })

  describe('of a Redis that refuses to be read', () => {
    /** What the sampler stores then, see `recordNothingRead`. */
    const refuse = async (connectionId: string, from: number, hours: number) => {
      const db = await getDb()
      const start = WEEK.getTime() + from * HOUR
      const range = and(
        eq(queueHistory.connectionId, connectionId),
        gte(queueHistory.capturedAt, new Date(start)),
        lt(queueHistory.capturedAt, new Date(start + hours * HOUR))
      )
      await db
        .update(queueHistory)
        .set({ sampledQueues: 0, sampledThrough: '', countedSeconds: 0, queues: {} })
        .where(range)
    }

    it('are not sent, as nothing is known', async () => {
      const seeded = await addOrganization(1)
      await refuse(seeded.connectionId, 0, 168)
      expect(await report(seeded)).toBeNull()
      expect(await tick()).toBe(0)
    })

    it('are called unknown when there is only an incident to report', async () => {
      const seeded = await addOrganization(1)
      await refuse(seeded.connectionId, 0, 168)
      await addIncident(seeded.id, seeded.connectionId)
      const result = await report(seeded)
      expect(result).toMatchObject({
        processed: null,
        failureRate: null,
        nothingFinished: false,
        nothingRead: true,
        worstQueues: [],
        longestWait: { state: 'unknown' },
      })
      expect(result?.notes).toHaveLength(1)
      expect(result?.notes[0]).toContain('not allowed to read the queues of 1 connection')
    })

    it('leave that connection out, and say so instead of reporting an outage', async () => {
      const seeded = await addOrganization(1, { hourly: ',,,,10,9,1', before: ',,,,10,8,2' })
      await addConnection(seeded.id, 2, { hourly: '', before: '' })
      await refuse(connectionOf(2), -168, 336)
      const result = await report(seeded)
      expect(result).toMatchObject({
        processed: { count: 1_680, atLeast: true },
        failureRate: 0.1,
        // The other connection is the same in both weeks.
        previousFailureRate: 0.2,
        nothingRead: false,
        longestWait: { state: 'unknown' },
      })
      expect(result?.notes).toHaveLength(1)
      expect(result?.notes[0]).toContain('not allowed to read')
    })

    it('are not compared when only one of the weeks could be read', async () => {
      for (const [index, from] of [-168, 0].entries()) {
        const seeded = await addOrganization(index * 2 + 1, { before: ',,,,10,8,2' })
        const other = index * 2 + 2
        await addConnection(seeded.id, other, { hourly: ',,,,10,9,1', before: ',,,,10,9,1' })
        await refuse(connectionOf(other), from, 168)
        expect((await report(seeded))?.previousFailureRate).toBeNull()
      }
    })

    it('say why a part of the week is missing', async () => {
      const seeded = await addOrganization(1, { hourly: ',,,,10,10', before: ',,,,10,10' })
      await refuse(seeded.connectionId, 100, 68)
      const result = await report(seeded)
      expect(result?.processed).toEqual({ count: 1_000, atLeast: true })
      expect(result?.previousFailureRate).toBeNull()
      expect(result?.longestWait).toEqual({ state: 'unknown' })
      expect(result?.notes.join()).toContain('not allowed to read')
      expect(result?.notes.join()).not.toContain('could only be recorded')
    })
  })

  it('are not compared when a queue could only be counted in one of the weeks', async () => {
    const seeded = await addOrganization(1, {
      hourly: ',,,,100,75,25',
      before: ',,,,100,50,50,,,3600,3600,d',
    })
    await addConnection(seeded.id, 2, { hourly: ',,,,100,99,1', before: ',,,,100,99,1' })
    const result = await report(seeded)
    expect(result?.failureRate).toBeCloseTo(0.13)
    expect(result?.previousFailureRate).toBeNull()
  })

  it('are not compared between a new connection and one that stopped', async () => {
    const seeded = await addOrganization(1, { hourly: ',,,,100,75,25' })
    await addConnection(seeded.id, 2, { before: ',,,,100,99,1' })
    expect((await report(seeded))?.previousFailureRate).toBeNull()
  })

  it('cover a day where the plan keeps a day, without looking further back', async () => {
    planDays = 1
    const seeded = await addOrganization(1, { hourly: ',,,,1000,900,100', before: ',,,,10,8,2' })
    const db = await getDb()
    await db.insert(queueHistory).values(
      // One sample before the day, which must not count.
      Array.from({ length: 289 }, (_, index) =>
        row(seeded.connectionId, new Date(MONDAY - (index + 1) * 300_000), ',,,,2,1,1', 5)
      )
    )
    const result = await report(seeded)
    expect(result).toMatchObject({
      shortPeriod: 'in the last 24 hours',
      processed: { count: 576, atLeast: false },
      subject: 'Org 1: 576 jobs processed in the last 24 hours',
    })
    expect(result?.previousFailureRate).toBeUndefined()
    expect(result?.notes).toEqual([
      'Queue history is kept for 24 hours on your plan, so the job numbers cover that time and not the whole week.',
    ])
  })

  it('only use what 14 days of history show of the week before', async () => {
    planDays = 14
    const seeded = await addOrganization(1, { before: ',,,,10,8,2' })
    const db = await getDb()
    // Beyond the plan: would change the rate if it were read.
    await db
      .update(queueHistory)
      .set({ queues: { [queueHistoryKey('mail/a b')]: ',,,,9999,,9999' } })
      .where(eq(queueHistory.capturedAt, new Date(WEEK.getTime() - 7 * DAY)))
    expect((await report(seeded))?.previousFailureRate).toBeCloseTo(0.2)
  })

  it('are not sent for a week in which nothing happened', async () => {
    const idle = await addOrganization(1, { hourly: '7,,,3' })
    expect(await report(idle)).toBeNull()
    await addIncident(idle.id, idle.connectionId, new Date(WEEK.getTime() - DAY))
    expect(await report(idle)).toBeNull()
    await addIncident(idle.id, idle.connectionId)
    expect((await report(idle))?.incidents).toEqual({ opened: 1, resolved: 0, open: 2 })
  })

  it('keep names from breaking the subject', async () => {
    const seeded = await addOrganization(1)
    const result = await report({ ...seeded, name: `A\r\nBcc: x@example.com ${'y'.repeat(200)}` })
    expect(result?.subject).not.toMatch(/[\r\n]/)
    expect(result?.subject.length).toBeLessThan(120)
  })
})

describe('unsubscribing', () => {
  const path = (token: string | null) => `/api/email/unsubscribe?token=${token}`

  it('accepts only its own signature', () => {
    const token = createUnsubscribeToken('sam') ?? ''
    expect(readUnsubscribeToken(token)).toBe('sam')
    const [, signature] = token.split('.')
    const forged = `${Buffer.from('kim').toString('base64url')}.${signature}`
    for (const bad of [
      undefined,
      '',
      '.',
      'sam',
      forged,
      `${token}x`,
      `${token}.x`,
      token.slice(1),
    ]) {
      expect(readUnsubscribeToken(bad)).toBeNull()
    }
    mutableEnv.BETTER_AUTH_SECRET = 'another'
    expect(readUnsubscribeToken(token)).toBeNull()
  })

  it('shows a page on GET and only acts on POST, without signing in', async () => {
    await addOrganization(1, { people: ['sam'] })
    const { app } = await createApiApp({ enableLogging: false })
    const url = path(createUnsubscribeToken('sam'))

    for (const method of ['GET', 'HEAD']) {
      const response = await app.request(url, { method })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    }
    expect(await weeklyEmailRepository.isOptedOut('sam')).toBe(false)

    // What a mail program sends (RFC 8058): no cookies, no origin.
    const oneClick = () =>
      app.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      })
    expect((await oneClick()).status).toBe(200)
    expect((await oneClick()).status).toBe(200)
    expect(await weeklyEmailRepository.isOptedOut('sam')).toBe(true)
    expect(await tick()).toBe(0)

    // Links of accounts that are gone, and broken ones.
    expect(
      (await app.request(path(createUnsubscribeToken('gone')), { method: 'POST' })).status
    ).toBe(200)
    expect((await app.request(path('x.y'), { method: 'POST' })).status).toBe(400)
    expect((await app.request(path('x.y'))).status).toBe(400)
  })

  it('is in every email, for the person who gets it', async () => {
    await addOrganization(1, { people: ['sam'] })
    await tick()
    const token = new URL(outbox[0]?.unsubscribeUrl ?? '').searchParams.get('token') ?? ''
    expect(outbox[0]?.unsubscribeUrl).toStartWith('https://app.example/api/email/unsubscribe?')
    expect(readUnsubscribeToken(token)).toBe('sam')
  })
})

describe('the setting', () => {
  it('needs a session, and tells whether the server sends the summary', async () => {
    const { app } = await createApiApp({ enableLogging: false })
    expect((await app.request('/api/user-settings/weekly-email')).status).toBe(401)
    const { default: routes } = await import('../routes/user-settings')
    const { Hono } = await import('hono')
    await addOrganization(1, { people: ['sam'] })
    const signedIn = new Hono()
      .use(async (c, next) => {
        c.set('user' as never, { id: 'sam', emailVerified: false } as never)
        await next()
      })
      .route('/', routes)
    const read = async () => (await signedIn.request('/weekly-email')).json()
    const write = (body: unknown) =>
      signedIn.request('/weekly-email', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect(await read()).toEqual({ enabled: true, subscribed: true, emailVerified: false })
    expect((await write({ subscribed: 'no' })).status).toBe(400)
    expect(await (await write({ subscribed: false })).json()).toEqual({ subscribed: false })
    expect(await read()).toMatchObject({ subscribed: false })
    await write({ subscribed: true })
    mutableEnv.DURABULL_WEEKLY_EMAIL_ENABLED = undefined
    expect(await read()).toMatchObject({ enabled: false, subscribed: true })
  })
})
