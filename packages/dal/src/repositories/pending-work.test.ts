import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { eq } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { alertDelivery } from '../db/schemas/alert-delivery/schema'
import { alertEvent } from '../db/schemas/alert-event/schema'
import { alertRule } from '../db/schemas/alert-rule/schema'
import { billingWebhookEvent } from '../db/schemas/billing/schema'
import { organization } from '../db/schemas/organization/schema'
import { TEST_DATABASES } from '../test-databases'
import { alertCheckCursorRepository } from './alert-check-cursor'
import { alertDeliveryRepository } from './alert-delivery'
import { alertEventRepository } from './alert-event'
import { alertRuleRepository } from './alert-rule'
import { billingRepository } from './billing'
import { pendingWorkRepository } from './pending-work'
import { redisConnectionRepository } from './redis-connection'
import { slackAlertMessageRepository } from './slack-alert-message'

const ORG = 'pending-work-org'
const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''
let connectionId = ''
let ruleId = ''
let eventId = ''

describe.each(TEST_DATABASES)('pending work on $database', ({ url }) => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-pending-work-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = url
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
    await closeDb()
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: 'Pending', slug: ORG, createdAt: now, updatedAt: now })
    const connection = await redisConnectionRepository.create({
      organizationId: ORG,
      name: 'Pending Redis',
      url: 'redis://localhost:6379',
    })
    connectionId = connection.id
  })

  beforeEach(async () => {
    const db = await getDb()
    await db.delete(alertRule).where(eq(alertRule.organizationId, ORG))
    await db.delete(billingWebhookEvent).where(eq(billingWebhookEvent.id, 'evt_synthetic'))
    const rule = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      name: 'Pending rule',
      type: 'failure_threshold',
      config: { count: 1, windowMinutes: 5 },
    })
    ruleId = rule.id
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: ORG,
      connectionId,
      queueName: 'email',
      type: 'failure_threshold',
      status: 'firing',
      summary: 'Synthetic incident',
      context: {},
      firedAt: new Date(),
    })
    eventId = event.id
  })

  afterAll(async () => {
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    await db.delete(billingWebhookEvent).where(eq(billingWebhookEvent.id, 'evt_synthetic'))
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalDir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = originalDir
    await rm(directory, { recursive: true, force: true })
  })

  it('finds nothing when all is quiet', async () => {
    expect(await pendingWorkRepository.hasAlertDeliveries()).toBe(false)
    expect(await pendingWorkRepository.hasIncidentCleanup()).toBe(false)
    expect(await pendingWorkRepository.hasBillingEvents()).toBe(false)
  })

  it('finds every delivery that could be claimed, now or later', async () => {
    const db = await getDb()
    await alertDeliveryRepository.enqueueMany([
      {
        alertEventId: eventId,
        organizationId: ORG,
        channelType: 'email',
        target: 'a@example.test',
      },
    ])
    const states = [
      { status: 'pending', nextRetryAt: null, claimedAt: null, waiting: true },
      { status: 'claimed', nextRetryAt: null, claimedAt: new Date(0), waiting: true },
      { status: 'failed', nextRetryAt: new Date(0), claimedAt: null, waiting: true },
      { status: 'failed', nextRetryAt: null, claimedAt: null, waiting: false },
      { status: 'delivered', nextRetryAt: null, claimedAt: null, waiting: false },
    ] as const
    for (const { waiting, ...state } of states) {
      await db.update(alertDelivery).set(state)
      expect(await pendingWorkRepository.hasAlertDeliveries()).toBe(waiting)
      expect((await alertDeliveryRepository.claimDue(5)).length > 0).toBe(waiting)
    }
  })

  it('finds incidents to clean up in Linear, and rules to delete', async () => {
    const db = await getDb()
    await alertEventRepository.resolve(eventId, ORG)
    expect(await pendingWorkRepository.hasIncidentCleanup()).toBe(true)
    await db.update(alertEvent).set({ linearResolutionSyncPending: false })
    expect(await pendingWorkRepository.hasIncidentCleanup()).toBe(false)
    await db.update(alertRule).set({ deletionRequestedAt: new Date() })
    expect(await pendingWorkRepository.hasIncidentCleanup()).toBe(true)
    expect(await alertRuleRepository.claimDeletionRequested(5, crypto.randomUUID())).toHaveLength(1)
  })

  it('finds Slack messages that show an older state', async () => {
    const [delivery] = await alertDeliveryRepository.enqueueMany([
      { alertEventId: eventId, organizationId: ORG, channelType: 'destination', target: 'slack' },
    ])
    await slackAlertMessageRepository.createOrGet({
      organizationId: ORG,
      alertEventId: eventId,
      alertDeliveryId: delivery?.id ?? '',
      slackTeamId: 'T1',
      channelId: 'C1',
      messageTs: '1.1',
      renderedState: 'firing',
    })
    expect(await pendingWorkRepository.hasIncidentCleanup()).toBe(false)
    const db = await getDb()
    await db.update(alertEvent).set({ acknowledgedAt: new Date() })
    expect(await pendingWorkRepository.hasIncidentCleanup()).toBe(true)
    expect(await slackAlertMessageRepository.claimOutOfSync()).toHaveLength(1)
  })

  it('finds Stripe events until they are processed or given up', async () => {
    const db = await getDb()
    await billingRepository.recordWebhookEvent({
      id: 'evt_synthetic',
      type: 'customer.updated',
      livemode: false,
      stripeObjectId: null,
      stripeCustomerId: null,
      organizationId: null,
      stripeCreatedAt: null,
    } as Parameters<typeof billingRepository.recordWebhookEvent>[0])
    for (const [status, waiting] of [
      ['pending', true],
      ['processing', true],
      ['failed', true],
      ['processed', false],
      ['dead', false],
    ] as const) {
      await db.update(billingWebhookEvent).set({ status })
      expect(await pendingWorkRepository.hasBillingEvents()).toBe(waiting)
    }
  })

  it('knows which failed jobs need no more work', async () => {
    const db = await getDb()
    const look = async () =>
      Object.fromEntries(await alertEventRepository.findJobEvents(ruleId, ['job:1', 'job:2']))
    await db.update(alertEvent).set({ dedupeKey: 'job:1' })
    expect(await look()).toEqual({ 'job:1': { id: eventId, settled: false } })
    await alertEventRepository.markNotificationSent(eventId)
    expect(await look()).toEqual({ 'job:1': { id: eventId, settled: true } })
    await db.update(alertEvent).set({ notificationSentAt: null, status: 'resolved' })
    expect(await look()).toEqual({ 'job:1': { id: eventId, settled: true } })
  })

  it('gives another fingerprint for every incident added or deleted, and only then', async () => {
    const db = await getDb()
    const key = `${ruleId}:email`
    const read = async () => {
      const fingerprint = (await alertEventRepository.findJobEventFingerprints([ruleId])).get(key)
      expect(['string', 'undefined']).toContain(typeof fingerprint)
      return fingerprint
    }
    const add = (dedupeKey: string) =>
      alertEventRepository.create({
        alertRuleId: ruleId,
        organizationId: ORG,
        connectionId,
        queueName: 'email',
        type: 'job_failed',
        status: 'firing',
        summary: 'Synthetic failure',
        context: {},
        firedAt: new Date(),
        dedupeKey,
      })
    expect(await read()).toBeUndefined()
    const first = await add('job:1')
    const one = await read()
    await alertEventRepository.markNotificationSent(first.id)
    await alertEventRepository.resolve(first.id, ORG)
    expect(await read()).toBe(one)

    await add('job:2')
    const two = await read()
    expect(two).not.toBe(one)
    await db.delete(alertEvent).where(eq(alertEvent.id, first.id))
    await add('job:3')
    expect((await read())?.split(':')[0]).toBe(two?.split(':')[0] ?? '')
    expect(await read()).not.toBe(two)
  })

  it('stores quiet observations together, except where a newer one exists', async () => {
    const at = new Date()
    const later = new Date(at.getTime() + 1_000)
    const observation = (queueName: string, lastCheckedAt: Date, lastFailedCount: number) => ({
      queueName,
      lastCheckedAt,
      observationToken: 'token',
      lastFailedCount,
      lastCompletedCount: 7,
    })
    const odd = `it's "odd" \\ {queue}`
    await alertCheckCursorRepository.recordQuiet(connectionId, [])
    await alertCheckCursorRepository.recordQuiet(connectionId, [
      observation('quiet-a', later, 1),
      observation(odd, at, 2),
    ])
    await alertCheckCursorRepository.recordQuiet(connectionId, [
      observation('quiet-a', at, 100),
      { ...observation(odd, later, 3), history: { v: 1, b: [1, 2, 3] } },
    ])
    const read = (name: string) =>
      alertCheckCursorRepository.findByConnectionQueue(connectionId, name)
    expect(await read('quiet-a')).toMatchObject({ lastFailedCount: 1, lastCheckedAt: later })
    expect(await read(odd)).toMatchObject({
      lastFailedCount: 3,
      lastCompletedCount: 7,
      lastCheckedAt: later,
    })
    expect((await read('quiet-a'))?.lastMetricsSnapshot).toEqual({
      kind: 'queue',
      evaluationApplied: true,
    })
    expect((await read(odd))?.lastMetricsSnapshot).toEqual({
      kind: 'queue',
      evaluationApplied: true,
      history: { v: 1, b: [1, 2, 3] },
    })
  })

  it('notes progress on an observation, but never on a newer one', async () => {
    const at = new Date()
    const observation = { connectionId, queueName: 'email', lastCheckedAt: at }
    const store = (observationToken: string, lastCheckedAt: Date) =>
      alertCheckCursorRepository.upsert({
        ...observation,
        lastCheckedAt,
        observationToken,
        lastFailedCount: 1,
        lastCompletedCount: 2,
        lastMetricsSnapshot: { kept: 1, evaluationApplied: false },
      })
    await store('first', at)
    const patch = (observationToken: string) =>
      alertCheckCursorRepository.patchSnapshot(
        { ...observation, observationToken },
        { evaluationApplied: true }
      )
    expect(await patch('first')).toBe(true)
    const read = () => alertCheckCursorRepository.findByConnectionQueue(connectionId, 'email')
    expect((await read())?.lastMetricsSnapshot).toEqual({ kept: 1, evaluationApplied: true })

    const newer = await store('second', new Date(at.getTime() + 1_000))
    expect(newer.lastMetricsSnapshot).toEqual({ kept: 1, evaluationApplied: false })
    expect(await patch('first')).toBe(false)
    expect((await read())?.lastMetricsSnapshot).toEqual({ kept: 1, evaluationApplied: false })
    // An older observation arriving late must not win either.
    expect((await store('late', at)).lastObservationToken).toBe('second')
  })
})
