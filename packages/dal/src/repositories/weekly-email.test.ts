import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { eq, like, sql } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { alertEvent } from '../db/schemas/alert-event/schema'
import { alertRule } from '../db/schemas/alert-rule/schema'
import { backgroundLease } from '../db/schemas/background-lease/schema'
import { billingResourceSuspension } from '../db/schemas/billing/schema'
import { member, organization } from '../db/schemas/organization/schema'
import { queueHistory } from '../db/schemas/queue-history/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { redisDiscoveredQueue } from '../db/schemas/redis-discovered-queue/schema'
import { user } from '../db/schemas/user/schema'
import { weeklyEmailDelivery } from '../db/schemas/weekly-email/schema'
import { TEST_DATABASES } from '../test-databases'
import { backgroundLeaseRepository } from './background-lease'
import { queueHistoryKey } from './queue-history'
import { weeklyEmailRepository as repository } from './weekly-email'

const ORG = 'weekly-org'
const CONNECTION = '77777777-7777-4777-8777-777777777777'
const WEEK = new Date('2026-12-14T00:00:00Z')
const WEEK_END = new Date('2026-12-21T00:00:00Z')
const WEEK_BEFORE = new Date('2026-12-07T00:00:00Z')
const HOUR = 3_600_000
const mutableEnv = env as { DATABASE_URL?: string }
const originalUrl = mutableEnv.DATABASE_URL
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''

async function addPerson(id: string, role = 'owner', overrides: { emailVerified?: boolean } = {}) {
  const db = await getDb()
  await db
    .insert(user)
    .values({ id, name: id, email: `${id}@example.com`, emailVerified: true, ...overrides })
  await db.insert(member).values({ id: `m-${id}`, organizationId: ORG, userId: id, role })
}

async function addHour(at: Date, queues: Record<string, string>, overrides = {}) {
  const db = await getDb()
  await db.insert(queueHistory).values({
    connectionId: CONNECTION,
    resolutionMinutes: 60,
    capturedAt: at,
    source: 'here',
    sampleCount: 12,
    countedSeconds: 3_600,
    queueCount: 2,
    sampledQueues: 2,
    waiting: 0,
    delayed: 0,
    active: 0,
    failed: 0,
    queues: Object.fromEntries(
      Object.entries(queues).map(([name, value]) => [queueHistoryKey(name), value])
    ),
    ...overrides,
  })
}

const organizations = async () =>
  (await repository.listOrganizations(WEEK, WEEK_END, '', 10)).map(({ id }) => id)
const recipients = () => repository.listRecipientIds(ORG, WEEK, 10)

describe.each(TEST_DATABASES)('weekly email on $database', ({ url }) => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-weekly-email-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = url
    await closeDb()
  })

  beforeEach(async () => {
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    await db.delete(user).where(like(user.email, '%@example.com'))
    await db.delete(backgroundLease)
    await db.insert(organization).values({ id: ORG, name: 'Weekly', slug: ORG })
    await db
      .insert(redisConnection)
      .values({ id: CONNECTION, name: 'Main', url: 'unused', organizationId: ORG })
  })

  afterAll(async () => {
    await closeDb()
    mutableEnv.DATABASE_URL = originalUrl
    if (originalDir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = originalDir
    await rm(directory, { recursive: true, force: true })
  })

  it('only addresses verified owners and admins with a seat who did not opt out', async () => {
    const db = await getDb()
    await addPerson('a-owner', 'owner')
    await addPerson('b-admin', 'member, admin')
    await addPerson('c-member', 'member')
    await addPerson('d-unverified', 'owner', { emailVerified: false })
    await addPerson('e-paused', 'admin')
    await addPerson('f-out', 'admin')
    await db.insert(billingResourceSuspension).values({
      organizationId: ORG,
      resourceKind: 'member',
      resourceId: 'm-e-paused',
      reason: 'test',
    })
    await repository.optOut('f-out')
    await repository.optOut('f-out')
    await repository.optOut('nobody')
    expect((await recipients()).sort()).toEqual(['a-owner', 'b-admin'])
    expect(await repository.isOptedOut('f-out')).toBe(true)
    await repository.optIn('f-out')
    expect((await recipients()).sort()).toEqual(['a-owner', 'b-admin', 'f-out'])
  })

  it('lists organizations with an active connection and history in the week', async () => {
    const db = await getDb()
    await addPerson('a-owner')
    await addHour(new Date(WEEK.getTime() - HOUR), {})
    await addHour(WEEK_END, {})
    expect(await organizations()).toEqual([])
    await addHour(WEEK, {})
    expect(await organizations()).toEqual([ORG])
    expect(await repository.listOrganizations(WEEK, WEEK_END, '99999999', 10)).toEqual([])

    await db.update(redisConnection).set({ enabled: false })
    expect(await organizations()).toEqual([])
    await db.update(redisConnection).set({ enabled: true })
    await db.insert(billingResourceSuspension).values({
      organizationId: ORG,
      resourceKind: 'connection',
      resourceId: CONNECTION,
      reason: 'test',
    })
    expect(await organizations()).toEqual([])
    expect(await repository.listConnections(ORG, 10)).toEqual([])
    await db.delete(billingResourceSuspension)

    await repository.claim(ORG, 'a-owner', WEEK, 100)
    expect(await organizations()).toEqual([])
  })

  it('lets one of many claim an email, and only while the person may get it', async () => {
    await addPerson('a-owner')
    await addPerson('b-admin', 'admin')
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => repository.claim(ORG, 'a-owner', WEEK, 100))
    )
    expect(claims.filter(Boolean)).toEqual([{ userId: 'a-owner', email: 'a-owner@example.com' }])
    // Another week is another email.
    expect(await repository.claim(ORG, 'a-owner', WEEK_BEFORE, 100)).not.toBeNull()

    // Said no, or left, after the list was made.
    await repository.optOut('b-admin')
    expect(await repository.claim(ORG, 'b-admin', WEEK, 100)).toBeNull()
    await repository.optIn('b-admin')
    const db = await getDb()
    await db.delete(member).where(eq(member.userId, 'b-admin'))
    expect(await repository.claim(ORG, 'b-admin', WEEK, 100)).toBeNull()
  })

  it('keeps to the weekly limit when several processes claim at once', async () => {
    const people = Array.from({ length: 8 }, (_, index) => `p-${index}`)
    for (const id of people) await addPerson(id)
    // Another week does not count.
    await repository.claim(ORG, 'p-0', WEEK_BEFORE, 3)
    const claims = await Promise.all(people.map((id) => repository.claim(ORG, id, WEEK, 3)))
    expect(claims.filter((claim) => claim === 'limit_reached')).toHaveLength(5)
    const db = await getDb()
    expect(
      await db.select().from(weeklyEmailDelivery).where(eq(weeklyEmailDelivery.weekStart, WEEK))
    ).toHaveLength(3)
  })

  it('puts whoever waited longest first, in an order that lasts the week', async () => {
    const people = Array.from({ length: 6 }, (_, index) => `p-${index}`)
    for (const id of people) await addPerson(id)
    const first = await recipients()
    expect([...first].sort()).toEqual(people)
    for (const id of first.slice(0, 2)) await repository.claim(ORG, id, WEEK_BEFORE, 100)
    const order = await recipients()
    expect(order.slice(4).sort()).toEqual(first.slice(0, 2).sort())
    await repository.claim(ORG, order[0] ?? '', WEEK, 100)
    expect(await recipients()).toEqual(order.slice(1))
  })

  it('refuses a process that lost the background lease', async () => {
    await addPerson('a-owner')
    const epoch = (await backgroundLeaseRepository.acquire('old', 60_000)) ?? 0
    const db = await getDb()
    await db.update(backgroundLease).set({ expiresAt: sql`now() - interval '1 second'` })
    const next = (await backgroundLeaseRepository.acquire('new', 60_000)) ?? 0
    expect(await repository.claim(ORG, 'a-owner', WEEK, 100, { epoch })).toBeNull()
    expect(await repository.claim(ORG, 'a-owner', WEEK, 100, { epoch: next })).not.toBeNull()
  })

  it('releases, finishes and forgets deliveries', async () => {
    const db = await getDb()
    await addPerson('a-owner')
    await repository.claim(ORG, 'a-owner', WEEK, 100)
    await repository.release(ORG, 'a-owner', WEEK)
    expect(await recipients()).toEqual(['a-owner'])
    await repository.claim(ORG, 'a-owner', WEEK, 100)
    await repository.finish(ORG, 'a-owner', WEEK, 'sent')
    expect(await db.select().from(weeklyEmailDelivery)).toMatchObject([{ status: 'sent' }])
    await repository.deleteOlderThan(WEEK)
    expect(await recipients()).toEqual([])
    await repository.deleteOlderThan(WEEK_END)
    expect(await recipients()).toEqual(['a-owner'])
  })

  it('counts incidents by when they opened and were resolved', async () => {
    const db = await getDb()
    const [rule] = await db
      .insert(alertRule)
      .values({
        organizationId: ORG,
        connectionId: CONNECTION,
        name: 'r',
        type: 'job_failed',
        config: {},
        notificationChannels: [],
      })
      .returning()
    const event = (status: 'firing' | 'resolved' | 'suppressed', fired: Date, done?: Date) => ({
      alertRuleId: rule?.id ?? '',
      organizationId: ORG,
      connectionId: CONNECTION,
      queueName: 'mail',
      type: 'job_failed',
      summary: 's',
      status,
      firedAt: fired,
      resolvedAt: done ?? null,
    })
    await db
      .insert(alertEvent)
      .values([
        event('firing', WEEK),
        event('firing', WEEK_BEFORE),
        event('resolved', WEEK_BEFORE, WEEK),
        event('resolved', WEEK, WEEK_END),
        event('suppressed', WEEK),
        event('resolved', WEEK_BEFORE, WEEK_BEFORE),
      ])
    expect(await repository.countIncidents(ORG, WEEK, WEEK_END)).toEqual({
      opened: 2,
      resolved: 1,
      open: 2,
    })
    // Nothing checks a suspended connection, so its incidents would stay open for good.
    await db.update(redisConnection).set({ unreachableSuspendedAt: WEEK_END })
    expect(await repository.countIncidents(ORG, WEEK, WEEK_END)).toEqual({
      opened: 0,
      resolved: 0,
      open: 0,
    })
  })

  it('adds up two weeks inside the database', async () => {
    const db = await getDb()
    await db.insert(redisDiscoveredQueue).values([
      { connectionId: CONNECTION, name: 'mail', state: 'confirmed' },
      { connectionId: CONNECTION, name: 'ünï/cödé 🐂', state: 'confirmed' },
    ])
    // waiting, delayed, active, failed, added, completed, failures, oldest, 3 x unknown, gap
    await addHour(new Date(WEEK.getTime() - HOUR), { mail: ',,,,10,9,1' })
    await addHour(
      WEEK,
      { mail: '5,,,,100,90,10,120', 'ünï/cödé 🐂': ',,,,7,1,6,900,,,,c', gone: ',,,,2,,2,30' },
      { waiting: 5, queueCount: 9 }
    )
    await addHour(new Date(WEEK.getTime() + HOUR), { mail: ',,,,1,,,,,3600,3600,d', old: 'x' })
    // Another Redis before the connection was changed.
    await addHour(new Date(WEEK_BEFORE.getTime()), { mail: ',,,,,500,500' }, { source: 'there' })

    const stats = await repository.summarizeConnection({
      connectionId: CONNECTION,
      resolutionMinutes: 60,
      from: WEEK,
      to: WEEK_END,
      previousFrom: WEEK_BEFORE,
    })
    expect(stats.current).toEqual({
      countedSeconds: 7_200,
      peakWaiting: 5,
      unreadQueues: 7,
      uncountedQueues: 2,
      added: 110,
      completed: 91,
      failures: 18,
      countableCompleted: 0,
      countableFailures: 2,
    })
    expect(stats.previous).toMatchObject({ countedSeconds: 3_600, completed: 9, failures: 1 })
    expect(stats.worst).toEqual([
      { name: 'mail', completed: 90, failures: 10, countable: false },
      { name: 'ünï/cödé 🐂', completed: 1, failures: 6, countable: false },
      { name: null, completed: 0, failures: 2, countable: true },
    ])
    expect(stats.longestWait).toEqual({ name: 'ünï/cödé 🐂', seconds: 900 })
  })

  it('takes no numbers from rows that say Redis refused to be read', async () => {
    const refused = { sampledQueues: 0, sampledThrough: '', countedSeconds: 0 }
    const summarize = () =>
      repository.summarizeConnection({
        connectionId: CONNECTION,
        resolutionMinutes: 60,
        from: WEEK,
        to: WEEK_END,
        previousFrom: WEEK_BEFORE,
      })
    await addHour(WEEK_BEFORE, {}, refused)
    await addHour(WEEK, {}, refused)
    expect(await summarize()).toEqual({
      current: null,
      previous: null,
      worst: [],
      longestWait: null,
      refusedSeconds: 3_600,
    })

    await addHour(new Date(WEEK.getTime() + HOUR), { mail: '3,,,,10,9,1' }, { waiting: 3 })
    expect(await summarize()).toMatchObject({
      current: { countedSeconds: 3_600, peakWaiting: 3, unreadQueues: 0, completed: 9 },
      previous: null,
      refusedSeconds: 3_600,
    })
  })

  it('answers for a connection without history', async () => {
    expect(
      await repository.summarizeConnection({
        connectionId: CONNECTION,
        resolutionMinutes: 60,
        from: WEEK,
        to: WEEK_END,
        previousFrom: null,
      })
    ).toEqual({ current: null, previous: null, worst: [], longestWait: null, refusedSeconds: 0 })
  })
})
