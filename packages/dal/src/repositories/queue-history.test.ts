import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { eq } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { backgroundLease } from '../db/schemas/background-lease/schema'
import { organization } from '../db/schemas/organization/schema'
import { queueHistory } from '../db/schemas/queue-history/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { TEST_DATABASES } from '../test-databases'
import { backgroundLeaseRepository } from './background-lease'
import {
  decodeQueueHistoryEntry,
  encodeQueueHistoryEntry,
  type QueueHistoryEntry,
  queueHistoryKey,
  queueHistoryRepository,
  queueHistorySource,
} from './queue-history'
import { redisDiscoveredQueueRepository } from './redis-discovered-queue'

const ORG = 'queue-history-org'
const CONNECTION = '88888888-8888-4888-8888-888888888888'
const SOURCE = queueHistorySource('redis://localhost:6379/0', 'bull')
const HOUR = Date.parse('2026-11-20T10:00:00Z')
const MINUTE = 60_000
const mutableEnv = env as { DATABASE_URL?: string }
const originalUrl = mutableEnv.DATABASE_URL
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''

const idle: QueueHistoryEntry = {
  waiting: 0,
  delayed: 0,
  active: 0,
  failed: 0,
  added: 0,
  completed: 0,
  failures: 0,
  oldestWaitingSeconds: null,
  addedUnknown: 0,
  completedUnknown: 0,
  failuresUnknown: 0,
  gap: null,
}

function sample(minute: number, queues: Record<string, string>, overrides = {}) {
  return {
    connectionId: CONNECTION,
    capturedAt: new Date(HOUR + minute * MINUTE),
    source: SOURCE,
    countedSeconds: 300,
    queueCount: 3,
    sampledQueues: 3,
    waiting: minute,
    delayed: 0,
    active: 0,
    failed: 0,
    added: 10,
    completed: 5,
    failures: null,
    addedSeconds: 300,
    completedSeconds: 300,
    queues,
    ...overrides,
  }
}

describe('queue history entries', () => {
  it('survive encoding and stay small', () => {
    const entry: QueueHistoryEntry = {
      ...idle,
      waiting: 12,
      failed: 3,
      added: 100,
      oldestWaitingSeconds: 0,
      completedUnknown: 300,
      gap: 'untraceable',
    }
    expect(encodeQueueHistoryEntry(entry)).toBe('12,,,3,100,,,0,,300,,d')
    expect(decodeQueueHistoryEntry(encodeQueueHistoryEntry(entry))).toEqual(entry)
    expect(encodeQueueHistoryEntry(idle)).toBe('')
    expect(decodeQueueHistoryEntry('')).toEqual(idle)
    expect(encodeQueueHistoryEntry(null)).toBe('x')
    expect(decodeQueueHistoryEntry('x')).toBeNull()
  })

  it('uses short keys for names of any kind', () => {
    const names = ['a', 'a ', 'A', 'x'.repeat(5_000), '{tag}:queue', 'ünï/cödé 🐂', '__proto__']
    const keys = names.map(queueHistoryKey)
    expect(new Set(keys).size).toBe(names.length)
    expect(keys.every((key) => /^[\w-]{10}$/.test(key))).toBe(true)
  })
})

describe.each(TEST_DATABASES)('queue history on $database', ({ url }) => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-queue-history-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = url
    await closeDb()
  })

  beforeEach(async () => {
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    await db.delete(backgroundLease)
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: 'History', slug: ORG, createdAt: now, updatedAt: now })
    await db.insert(redisConnection).values({
      id: CONNECTION,
      name: 'Redis',
      url: 'redis://localhost:6379/0',
      environment: 'development',
      isDefault: true,
      organizationId: ORG,
      createdAt: now,
      updatedAt: now,
    })
  })

  afterAll(async () => {
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    await closeDb()
    mutableEnv.DATABASE_URL = originalUrl
    if (originalDir) process.env.DURABULL_PGLITE_DIR = originalDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(directory, { recursive: true, force: true })
  })

  const readHour = async (queueName: string) => {
    const [row] = await queueHistoryRepository.findQueuePoints({
      connectionId: CONNECTION,
      source: SOURCE,
      resolutionMinutes: 60,
      from: new Date(HOUR),
      toExclusive: new Date(HOUR + 60 * MINUTE),
      queueName,
    })
    return row
  }
  const hour = [new Date(HOUR), new Date(HOUR + 60 * MINUTE)] as const

  it('keeps the first of two samples for the same time', async () => {
    expect(await queueHistoryRepository.record(sample(5, { a: '1' }))).toBe(true)
    expect(await queueHistoryRepository.record(sample(5, { a: '2' }))).toBe(false)
    const latest = await queueHistoryRepository.findLatest(CONNECTION, SOURCE)
    expect(latest).toMatchObject({ waiting: 5, added: 10, failures: null })
  })

  it('refuses a sample from a process that lost its lease', async () => {
    const epoch = await backgroundLeaseRepository.acquire('old', 60_000)
    if (epoch === null) throw new Error('no lease')
    expect(await queueHistoryRepository.record(sample(0, {}), { epoch })).toBe(true)
    await backgroundLeaseRepository.release('old', epoch)
    await backgroundLeaseRepository.acquire('new', 60_000)
    expect(await queueHistoryRepository.record(sample(5, {}), { epoch })).toBe(false)
  })

  it('builds one hourly row with peaks, sums and what was not known', async () => {
    const [busy, gone, quiet] = ['busy', 'gone', 'quiet'].map(queueHistoryKey)
    await queueHistoryRepository.record(
      sample(0, { [busy]: '4,,1,,10,,,30,,300,300,d', [gone]: 'x' }, { sampledThrough: 'zeta' })
    )
    await queueHistoryRepository.record(
      sample(5, { [busy]: '9,2,,1,20,5,,7,,,,', [gone]: 'x', [quiet]: '' })
    )
    // Belongs to the next hour.
    await queueHistoryRepository.record(sample(60, { [busy]: '99' }))

    expect(await queueHistoryRepository.findConnectionsToRollUp(...hour)).toEqual([CONNECTION])
    expect(await queueHistoryRepository.rollUp(CONNECTION, ...hour)).toBe(1)
    expect(await queueHistoryRepository.findConnectionsToRollUp(...hour)).toEqual([])
    expect(await queueHistoryRepository.rollUp(CONNECTION, ...hour)).toBe(0)

    const row = await readHour('busy')
    expect(row).toMatchObject({ sampleCount: 2, countedSeconds: 600 })
    expect(decodeQueueHistoryEntry(row?.value ?? '')).toEqual({
      waiting: 9,
      delayed: 2,
      active: 1,
      failed: 1,
      added: 30,
      completed: 5,
      failures: 0,
      oldestWaitingSeconds: 30,
      addedUnknown: 0,
      completedUnknown: 300,
      failuresUnknown: 300,
      gap: 'untraceable',
    })
    expect((await readHour('gone'))?.value).toBe('x')
    expect((await readHour('quiet'))?.value).toBeNull()
    expect((await readHour('zeta'))?.inScope).toBe(true)
    expect((await readHour('zeta1'))?.inScope).toBe(false)

    const [totals] = await queueHistoryRepository.findTotals({
      connectionId: CONNECTION,
      source: SOURCE,
      resolutionMinutes: 60,
      from: hour[0],
      toExclusive: hour[1],
    })
    expect(totals).toMatchObject({ waiting: 5, added: 20, completed: 10, failures: null })
  })

  it('still knows the idle queues of an hour in which Redis refused one sample', async () => {
    const refused = { sampledQueues: 0, sampledThrough: '', countedSeconds: 0, waiting: 0 }
    await queueHistoryRepository.record(sample(0, {}))
    await queueHistoryRepository.record(sample(5, {}, { ...refused, added: null, completed: null }))
    await queueHistoryRepository.record(sample(10, {}))
    await queueHistoryRepository.rollUp(CONNECTION, ...hour)
    expect(await readHour('idle')).toMatchObject({ inScope: true, countedSeconds: 600 })

    // An hour without any answer says nothing about any queue.
    const next = [new Date(HOUR + 60 * MINUTE), new Date(HOUR + 120 * MINUTE)] as const
    await queueHistoryRepository.record(sample(60, {}, refused))
    await queueHistoryRepository.rollUp(CONNECTION, ...next)
    const [row] = await queueHistoryRepository.findQueuePoints({
      connectionId: CONNECTION,
      source: SOURCE,
      resolutionMinutes: 60,
      from: next[0],
      toExclusive: next[1],
      queueName: 'idle',
    })
    expect(row?.inScope).toBe(false)
  })

  it('knows since when a queue discovered during the hour was counted', async () => {
    const late = queueHistoryKey('late')
    const gone = queueHistoryKey('gone')
    for (let minute = 0; minute < 60; minute += 5) {
      const queues: Record<string, string> = {}
      if (minute === 45) queues[late] = '1,,,,,,,,300,300,300,a'
      if (minute > 45) queues[late] = ',,,,100,100'
      queues[gone] = minute < 30 ? ',,,,100,100' : 'x'
      await queueHistoryRepository.record(sample(minute, queues))
    }
    await queueHistoryRepository.rollUp(CONNECTION, ...hour)
    // Two samples of five minutes each were counted: 20 jobs a minute, not 200 in a whole hour.
    expect(decodeQueueHistoryEntry((await readHour('late'))?.value ?? '')).toMatchObject({
      added: 200,
      addedUnknown: 3_000,
      completedUnknown: 3_000,
      failuresUnknown: 3_000,
    })
    expect(decodeQueueHistoryEntry((await readHour('gone'))?.value ?? '')).toMatchObject({
      added: 600,
      addedUnknown: 1_800,
    })
  })

  it('adds up the time in which each total was known', async () => {
    await queueHistoryRepository.record(sample(0, {}, { completed: null, completedSeconds: 0 }))
    await queueHistoryRepository.record(sample(5, {}))
    await queueHistoryRepository.rollUp(CONNECTION, ...hour)
    const [totals] = await queueHistoryRepository.findTotals({
      connectionId: CONNECTION,
      source: SOURCE,
      resolutionMinutes: 60,
      from: hour[0],
      toExclusive: hour[1],
    })
    expect(totals).toMatchObject({
      countedSeconds: 600,
      added: 20,
      addedSeconds: 600,
      completed: 5,
      completedSeconds: 300,
      failures: null,
      failuresSeconds: 0,
    })
  })

  it('keeps the history of another Redis apart, but not that of a new password', async () => {
    const other = queueHistorySource('redis://other:6379/0', 'bull')
    await queueHistoryRepository.record(sample(0, {}))
    await queueHistoryRepository.record(sample(5, {}, { source: other }))
    await queueHistoryRepository.rollUp(CONNECTION, ...hour)
    expect(await readHour('any')).toBeUndefined()
    const [totals] = await queueHistoryRepository.findTotals({
      connectionId: CONNECTION,
      source: other,
      resolutionMinutes: 60,
      from: hour[0],
      toExclusive: hour[1],
    })
    expect(totals).toMatchObject({ sampleCount: 1, waiting: 5 })
    expect(await queueHistoryRepository.findLatest(CONNECTION, SOURCE)).toMatchObject({
      waiting: 0,
    })

    expect(queueHistorySource('rediss://me:secret@LOCALHOST', 'bull')).toBe(SOURCE)
    expect(queueHistorySource('redis://localhost:6379/1', 'bull')).not.toBe(SOURCE)
    expect(queueHistorySource('redis://localhost:6379/0', 'jobs')).not.toBe(SOURCE)
  })

  it('rolls up an hour in which every queue was idle', async () => {
    await queueHistoryRepository.record(sample(0, {}))
    expect(await queueHistoryRepository.rollUp(CONNECTION, ...hour)).toBe(1)
    expect((await readHour('any'))?.value).toBeNull()
  })

  it('deletes old rows in batches, by resolution and by connection', async () => {
    for (const minute of [0, 5, 10]) await queueHistoryRepository.record(sample(minute, {}))
    await queueHistoryRepository.rollUp(CONNECTION, ...hour)
    const later = new Date(HOUR + 24 * 60 * MINUTE)
    expect(await queueHistoryRepository.deleteOlderThan(later, 10, { connectionIds: [] })).toBe(0)
    expect(await queueHistoryRepository.deleteOlderThan(hour[0], 10)).toBe(0)
    expect(await queueHistoryRepository.deleteOlderThan(later, 2, { resolutionMinutes: 5 })).toBe(2)
    expect(await queueHistoryRepository.deleteOlderThan(later, 2, { resolutionMinutes: 5 })).toBe(1)
    expect(
      await queueHistoryRepository.deleteOlderThan(later, 5, { connectionIds: [CONNECTION] })
    ).toBe(1)
  })

  it('goes away with its connection', async () => {
    await queueHistoryRepository.record(sample(0, {}))
    const db = await getDb()
    await db.delete(redisConnection).where(eq(redisConnection.id, CONNECTION))
    expect(await db.select().from(queueHistory)).toEqual([])
  })

  it('lists names in byte order', async () => {
    await redisDiscoveredQueueRepository.upsertConfirmedQueues(
      CONNECTION,
      ['b', 'B', 'a', '_', 'é', 'z'],
      new Date()
    )
    expect(await queueHistoryRepository.listQueueNames(CONNECTION, 10)).toEqual([
      'B',
      '_',
      'a',
      'b',
      'z',
      'é',
    ])
    expect(await queueHistoryRepository.listQueueNames(CONNECTION, 2)).toEqual(['B', '_'])
  })
})
