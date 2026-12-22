import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type AlertRule,
  alertDeliveryRepository,
  alertEventRepository,
  alertRuleRepository,
  alertWebhookDestinationRepository,
  closeDb,
  getDb,
  organization,
  redisConnectionRepository,
} from '@durabull/dal'
import * as email from '@durabull/email'
import { env } from '@durabull/env'
import { eq, sql } from 'drizzle-orm'
import type { NotificationChannel } from './alert-notifier'
import * as redisModule from './redis'
import { __settledFailedJobsTestUtils } from './settled-failed-jobs'

/**
 * What people receive for failed jobs, minute by minute: the monitor, the notifier and the
 * delivery sweep are real, only Redis and the mail provider are not. Runs on the embedded
 * database or, with DURABULL_TEST_POSTGRES_URL, on a disposable PostgreSQL.
 */
const realEmail = { ...email }
const realRedis = { ...redisModule }
const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const original = {
  DATABASE_URL: mutableEnv.DATABASE_URL,
  DURABULL_ENV_CONNECTIONS: mutableEnv.DURABULL_ENV_CONNECTIONS,
  DURABULL_REDIS_URL_ENCRYPTION_KEY: mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY,
}
const originalDir = process.env.DURABULL_PGLITE_DIR
const ORG = 'failed-job-notifications'
const queueName = 'reports'
let directory = ''

const A = 'a@example.test'
const B = 'b@example.test'
const to = (target: string): NotificationChannel => ({ type: 'email', target })

/** Mails since the last look, and addresses the provider refuses for the moment. */
let sent: string[] = []
let refused = new Set<string>()
/** Failed jobs in Redis, newest first. */
let failed: string[] = []
/** Runs once in the middle of the next poll, when it asks Redis for the failed jobs. */
let duringPoll: (() => Promise<void>) | undefined
let rule: AlertRule
let connectionId = ''

function takeSent() {
  const taken = sent.sort()
  sent = []
  return taken
}

/** One minute: a poll, and the delivery sweep that runs every 15 seconds. */
async function minute(): Promise<string[]> {
  const { __alertMonitorTestUtils } = await import('./alert-monitor')
  await __alertMonitorTestUtils.processConnection(connectionId, [rule])
  await __alertMonitorTestUtils.processDueAlertDeliveries()
  return takeSent()
}

/** Makes retries and abandoned claims due, as if this much time had passed. */
async function pass(minutes: number) {
  const db = await getDb()
  await db.execute(sql`UPDATE alert_delivery SET
    next_retry_at = next_retry_at - make_interval(mins => ${minutes}),
    claimed_at = claimed_at - make_interval(mins => ${minutes})`)
}

/** What a new process knows: nothing. */
const restart = () => __settledFailedJobsTestUtils.scans.clear()

const incidents = () => alertEventRepository.findByRule(rule.id, { offset: 0, limit: 20 })
const deleteIncidents = async () => {
  const db = await getDb()
  await db.execute(sql`DELETE FROM alert_event WHERE alert_rule_id = ${rule.id}`)
}

async function useRule(channels: NotificationChannel[]) {
  rule = await alertRuleRepository.create({
    organizationId: ORG,
    connectionId,
    queueName,
    name: 'Failed jobs',
    type: 'job_failed',
    config: {},
    notificationChannels: channels,
  })
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-failed-job-notifications-'))
  process.env.DURABULL_PGLITE_DIR = directory
  mutableEnv.DATABASE_URL = process.env.DURABULL_TEST_POSTGRES_URL
  mutableEnv.DURABULL_ENV_CONNECTIONS = false
  mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
  await closeDb()
  const db = await getDb()
  const now = new Date()
  await db
    .insert(organization)
    .values({ id: ORG, name: 'Synthetic', slug: ORG, createdAt: now, updatedAt: now })
})

beforeEach(async () => {
  sent = []
  refused = new Set()
  failed = ['job-1']
  duringPoll = undefined
  const connection = await redisConnectionRepository.create({
    organizationId: ORG,
    name: `Synthetic ${randomUUID()}`,
    url: 'redis://localhost:6379',
  })
  connectionId = connection.id
  mock.module('@durabull/email', () => ({
    ...realEmail,
    isEmailConfigured: () => true,
    sendAlertNotificationEmail: async ({ to: target }: { to: string }) => {
      if (refused.has(target)) throw new Error('Mail provider is unavailable')
      sent.push(target)
    },
  }))
  const job = async (id: string) => ({ id, finishedOn: Date.now() })
  const read = async (start: number, end: number) => {
    const hook = duringPoll
    duringPoll = undefined
    await hook?.()
    return failed.slice(start, end + 1)
  }
  const queue = {
    getRanges: async (_: string[], start: number, end: number) => read(start, end),
    getJob: job,
    getJobs: async (_: string[], start: number, end: number) =>
      Promise.all((await read(start, end)).map(job)),
    getJobCounts: async () => ({ failed: failed.length }),
    getMetrics: async () => ({ meta: { count: 0 }, data: [], count: 0 }),
  }
  mock.module('./redis', () => ({ ...realRedis, getQueue: async () => queue }))
})

afterEach(() => {
  mock.restore()
  mock.module('@durabull/email', () => realEmail)
  mock.module('./redis', () => realRedis)
})

afterAll(async () => {
  const db = await getDb()
  await db.delete(organization).where(eq(organization.id, ORG))
  await closeDb()
  Object.assign(mutableEnv, original)
  if (originalDir === undefined) delete process.env.DURABULL_PGLITE_DIR
  else process.env.DURABULL_PGLITE_DIR = originalDir
  await rm(directory, { recursive: true, force: true })
})

const rules: Array<{ name: string; targets: string[] }> = [
  { name: 'no channel', targets: [] },
  { name: 'one channel', targets: [A] },
  { name: 'two channels', targets: [A, B] },
]
describe.each(rules)('a failed job with $name', ({ targets }) => {
  beforeEach(() => useRule(targets.map(to)))

  it('is announced once', async () => {
    expect(await minute()).toEqual(targets)
    for (let i = 0; i < 4; i += 1) expect(await minute()).toEqual([])
    expect(await incidents()).toHaveLength(1)
  })

  it('is announced in the next minute if queuing the notifications failed', async () => {
    spyOn(alertDeliveryRepository, 'enqueueMany').mockRejectedValueOnce(
      new Error('Connection lost')
    )
    expect(await minute()).toEqual([])
    expect(await minute()).toEqual(targets)
    expect(await minute()).toEqual([])
  })

  it('is announced by the next process if this one ended before queuing', async () => {
    spyOn(alertDeliveryRepository, 'enqueueMany').mockRejectedValueOnce(new Error('Process ended'))
    expect(await minute()).toEqual([])
    restart()
    expect(await minute()).toEqual(targets)
    expect(await minute()).toEqual([])
  })

  it('is announced once even if the answer to a successful queuing was lost', async () => {
    const enqueue = alertDeliveryRepository.enqueueMany.bind(alertDeliveryRepository)
    spyOn(alertDeliveryRepository, 'enqueueMany').mockImplementationOnce(async (inputs) => {
      await enqueue(inputs)
      throw new Error('Connection lost')
    })
    const all = [...(await minute()), ...(await minute()), ...(await minute())]
    expect(all.sort()).toEqual(targets)
  })

  it('is announced again in the next minute once its incident was deleted', async () => {
    for (let i = 0; i < 4; i += 1) await minute()
    await deleteIncidents()
    expect(await minute()).toEqual(targets)
    expect(await minute()).toEqual([])
  })

  // The poll under way has already read which incidents exist, so it may take the next one.
  it('is announced again within two minutes if its incident is deleted during a poll', async () => {
    for (let i = 0; i < 4; i += 1) await minute()
    duringPoll = deleteIncidents
    const first = await minute()
    const second = await minute()
    expect([...first, ...second].sort()).toEqual(targets)
    expect(await minute()).toEqual([])
    expect(await incidents()).toHaveLength(1)
  })

  it('is announced if another process recreated the incident but ended before queuing', async () => {
    for (let i = 0; i < 4; i += 1) await minute()
    await deleteIncidents()
    await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: ORG,
      connectionId,
      queueName,
      type: 'job_failed',
      status: 'firing',
      summary: 'From another process',
      context: { jobId: 'job-1' },
      firedAt: new Date(),
      dedupeKey: `job:${connectionId}:${queueName}:job-1`,
    })
    expect(await minute()).toEqual(targets)
    expect(await minute()).toEqual([])
  })

  it('is not announced again when it is retried and fails under the same id', async () => {
    await minute()
    // Between two polls, so that no poll sees it gone.
    failed = []
    failed = ['job-1']
    expect(await minute()).toEqual([])
    // Across a poll that sees it gone.
    failed = []
    expect(await minute()).toEqual([])
    failed = ['job-1']
    expect(await minute()).toEqual([])
    expect(await minute()).toEqual([])
    expect(await incidents()).toHaveLength(1)
  })

  it('does not hide a new failure', async () => {
    for (let i = 0; i < 4; i += 1) await minute()
    failed = ['job-2', 'job-1']
    expect(await minute()).toEqual(targets)
    expect(await minute()).toEqual([])
  })

  it('is not announced if it was resolved before its notifications were queued', async () => {
    spyOn(alertDeliveryRepository, 'enqueueMany').mockRejectedValueOnce(new Error('Process ended'))
    await minute()
    const [incident] = await incidents()
    await alertEventRepository.resolve(incident?.id ?? '', ORG)
    restart()
    expect(await minute()).toEqual([])
  })
})

describe('a failed job with several channels', () => {
  it('reaches all of them although one could not be prepared at first', async () => {
    await useRule([to(A), { type: 'webhook', destinationId: randomUUID() } as NotificationChannel])
    spyOn(alertWebhookDestinationRepository, 'findById').mockRejectedValueOnce(
      new Error('Connection lost')
    )
    // Queued together or not at all.
    expect(await minute()).toEqual([])
    const [incident] = await incidents()
    expect(await alertDeliveryRepository.listByEvent(incident?.id ?? '')).toHaveLength(0)
    expect(await minute()).toEqual([A])
    expect(await alertDeliveryRepository.listByEvent(incident?.id ?? '')).toHaveLength(2)
  })

  it('retries only the one that failed, until it goes through', async () => {
    await useRule([to(A), to(B)])
    refused.add(B)
    expect(await minute()).toEqual([A])
    for (let i = 0; i < 3; i += 1) {
      await pass(61)
      expect(await minute()).toEqual([])
    }
    refused.clear()
    await pass(61)
    expect(await minute()).toEqual([B])
    await pass(61)
    expect(await minute()).toEqual([])
    expect((await incidents())[0]?.notificationSentAt).toBeInstanceOf(Date)
  })

  it('retries across a restart', async () => {
    await useRule([to(A), to(B)])
    refused.add(B)
    expect(await minute()).toEqual([A])
    refused.clear()
    restart()
    await pass(61)
    expect(await minute()).toEqual([B])
  })

  it('reaches the second one if the process ended after the first', async () => {
    await useRule([to(A), to(B)])
    refused.add(B)
    expect(await minute()).toEqual([A])
    refused.clear()
    const db = await getDb()
    await db.execute(sql`UPDATE alert_delivery SET status = 'claimed', claimed_at = now(),
      next_retry_at = NULL, attempt_count = 0 WHERE target = ${B} AND status = 'failed'`)
    restart()
    expect(await minute()).toEqual([])
    await pass(11)
    expect(await minute()).toEqual([B])
    await pass(11)
    expect(await minute()).toEqual([])
  })

  it('reaches one that was added while the incident was not announced everywhere', async () => {
    await useRule([to(A)])
    refused.add(A)
    for (let i = 0; i < 3; i += 1) expect(await minute()).toEqual([])
    const { rule: edited } = await alertRuleRepository.updateIfCurrent(
      rule.id,
      ORG,
      { notificationChannels: [to(A), to(B)] },
      rule,
      { resolveActive: false }
    )
    if (!edited) throw new Error('The rule was not updated')
    rule = edited
    expect(await minute()).toEqual([B])
    refused.clear()
    await pass(61)
    expect(await minute()).toEqual([A])
  })
})
