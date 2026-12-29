import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { eq, sql } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { alertDelivery } from '../db/schemas/alert-delivery/schema'
import { backgroundLease } from '../db/schemas/background-lease/schema'
import { billingWebhookEvent } from '../db/schemas/billing/schema'
import { organization } from '../db/schemas/organization/schema'
import { TEST_DATABASES } from '../test-databases'
import { alertDeliveryRepository, STALE_CLAIM_MS } from './alert-delivery'
import { alertEventRepository } from './alert-event'
import { alertRuleRepository } from './alert-rule'
import { backgroundLeaseRepository } from './background-lease'
import { billingRepository } from './billing'
import { redisConnectionRepository } from './redis-connection'

const ORG = 'background-lease-org'
const TTL = 60_000
const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const original = { ...mutableEnv }
const originalDir = process.env.DURABULL_PGLITE_DIR
let directory = ''
let eventId = ''

/** Lets the lease run out, as if its owner had crashed or been paused. */
async function expireLease() {
  const db = await getDb()
  await db.update(backgroundLease).set({ expiresAt: sql`now() - interval '1 second'` })
}

async function queueDelivery(target: string) {
  await alertDeliveryRepository.enqueueMany([
    { alertEventId: eventId, organizationId: ORG, channelType: 'email', target },
  ])
}

async function owner(holder: string) {
  const epoch = await backgroundLeaseRepository.acquire(holder, TTL)
  if (epoch === null) throw new Error(`${holder} did not get the lease`)
  return { epoch }
}

describe.each(TEST_DATABASES)('background lease on $database', ({ url }) => {
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-background-lease-'))
    process.env.DURABULL_PGLITE_DIR = directory
    mutableEnv.DATABASE_URL = url
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
    await closeDb()
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: 'Lease', slug: ORG, createdAt: now, updatedAt: now })
    const connection = await redisConnectionRepository.create({
      name: 'Redis',
      url: 'redis://localhost:6379/0',
      environment: 'development',
      isDefault: true,
      organizationId: ORG,
    })
    const rule = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId: connection.id,
      queueName: 'mail',
      name: 'Failures',
      type: 'failure_threshold',
      config: { count: 5, windowMinutes: 5 },
      cooldownMinutes: 30,
    })
    const event = await alertEventRepository.create({
      alertRuleId: rule.id,
      organizationId: ORG,
      connectionId: connection.id,
      queueName: 'mail',
      type: 'failure_threshold',
      status: 'firing',
      summary: 'Too many failures',
      context: {},
      firedAt: now,
    })
    eventId = event.id
  })

  afterEach(async () => {
    const db = await getDb()
    await db.delete(alertDelivery)
    await db.delete(billingWebhookEvent)
    await expireLease()
  })

  afterAll(async () => {
    const db = await getDb()
    await db.delete(organization).where(eq(organization.id, ORG))
    await db.delete(backgroundLease)
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalDir) process.env.DURABULL_PGLITE_DIR = originalDir
    else delete process.env.DURABULL_PGLITE_DIR
    await rm(directory, { recursive: true, force: true })
  })

  it('has one holder at a time and hands over on release', async () => {
    const old = await owner('old')
    expect(await backgroundLeaseRepository.acquire('new', TTL)).toBeNull()
    expect(await backgroundLeaseRepository.renew('old', old.epoch, TTL)).toBe(true)
    // A stranger can neither renew nor give away what it does not hold.
    expect(await backgroundLeaseRepository.renew('new', old.epoch, TTL)).toBe(false)
    await backgroundLeaseRepository.release('new', old.epoch)
    expect(await backgroundLeaseRepository.acquire('new', TTL)).toBeNull()

    await backgroundLeaseRepository.release('old', old.epoch)
    expect(await backgroundLeaseRepository.acquire('new', TTL)).toBe(old.epoch + 1)
  })

  it('goes to a successor after a crash, and the crashed owner cannot revive it', async () => {
    const crashed = await owner('crashed')
    await expireLease()
    // Not even while nobody has taken over yet: work may already have been skipped.
    expect(await backgroundLeaseRepository.renew('crashed', crashed.epoch, TTL)).toBe(false)
    const next = await owner('next')
    expect(next.epoch).toBeGreaterThan(crashed.epoch)
    expect(await backgroundLeaseRepository.renew('crashed', crashed.epoch, TTL)).toBe(false)
    await backgroundLeaseRepository.release('crashed', crashed.epoch)
    expect(await backgroundLeaseRepository.renew('next', next.epoch, TTL)).toBe(true)
  })

  it('gives a holder its own lease again when it missed the first answer', async () => {
    const first = await owner('same')
    expect((await owner('same')).epoch).toBe(first.epoch + 1)
  })

  it('refuses every claim of an owner whose lease ran out or went on', async () => {
    await queueDelivery('ops@example.com')
    await billingRepository.recordWebhookEvent({
      id: 'evt_fenced',
      type: 'invoice.paid',
      livemode: false,
      stripeObjectId: null,
      stripeCustomerId: 'cus_1',
      stripeCreatedAt: new Date(),
    })
    const webhooks = (fence: { epoch: number }) =>
      billingRepository.claimWebhookEvents({ now: new Date(), limit: 5, staleClaimMs: TTL, fence })

    const stale = await owner('stale')
    await expireLease()
    for (const takeover of [null, 'successor']) {
      if (takeover) await owner(takeover)
      expect(await alertDeliveryRepository.claimDue(10, stale)).toEqual([])
      expect(await alertDeliveryRepository.claimDueForEvent(eventId, 10, stale)).toEqual([])
      expect(await webhooks(stale)).toEqual([])
    }

    // Nothing was lost: the owner of the day gets all of it.
    const current = await owner('successor')
    expect(await alertDeliveryRepository.claimDue(10, current)).toHaveLength(1)
    expect(await webhooks(current)).toHaveLength(1)
  })

  it('keeps unfenced claims working, for retries that a person asks for', async () => {
    await owner('somebody else')
    await queueDelivery('ops@example.com')
    expect(await alertDeliveryRepository.claimDueForEvent(eventId)).toHaveLength(1)
  })

  it('lets a former owner record a message it did send, but not over a successor', async () => {
    await queueDelivery('sent@example.com')
    const former = await owner('former')
    const [mine] = await alertDeliveryRepository.claimDue(10, former)
    await expireLease()
    const successor = await owner('successor')

    // The successor leaves a fresh claim alone, so recording the result avoids a second message.
    expect(await alertDeliveryRepository.claimDue(10, successor)).toEqual([])
    expect(await alertDeliveryRepository.markDelivered(mine.id, {}, mine.claimedAt!)).toBe(true)
    expect(await alertDeliveryRepository.claimDue(10, successor)).toEqual([])

    await queueDelivery('stalled@example.com')
    const [stalled] = await alertDeliveryRepository.claimDue(10, successor)
    const db = await getDb()
    const longAgo = new Date(Date.now() - STALE_CLAIM_MS - 1_000)
    await db
      .update(alertDelivery)
      .set({ claimedAt: longAgo })
      .where(eq(alertDelivery.id, stalled.id))
    const [again] = await alertDeliveryRepository.claimDue(10, successor)
    expect(again.id).toBe(stalled.id)
    // The first claimant wakes up. None of its results may touch the second claim.
    expect(await alertDeliveryRepository.markDelivered(stalled.id, {}, longAgo)).toBe(false)
    expect(await alertDeliveryRepository.releaseClaim(stalled.id, longAgo)).toBe(false)
    expect(
      await alertDeliveryRepository.markFailed(stalled.id, {
        error: 'late',
        retryable: false,
        expectedClaimedAt: longAgo,
      })
    ).toBe(false)
    expect(await alertDeliveryRepository.markDelivered(again.id, {}, again.claimedAt!)).toBe(true)
  })

  it('makes a delivery that was handed back available at once, with its attempts intact', async () => {
    await queueDelivery('ops@example.com')
    const [claimed] = await alertDeliveryRepository.claimDue(10, await owner('stopping'))
    expect(await alertDeliveryRepository.releaseClaim(claimed.id, claimed.claimedAt!)).toBe(true)
    await expireLease()
    const [again] = await alertDeliveryRepository.claimDue(10, await owner('next'))
    expect(again).toMatchObject({ id: claimed.id, attemptCount: 0, status: 'claimed' })
  })

  it('does not let a stale webhook claim overwrite the result of a newer one', async () => {
    await billingRepository.recordWebhookEvent({
      id: 'evt_stale',
      type: 'invoice.paid',
      livemode: false,
      stripeObjectId: null,
      stripeCustomerId: 'cus_1',
      stripeCreatedAt: new Date(),
    })
    const claim = (staleClaimMs: number) =>
      billingRepository.claimWebhookEvents({ now: new Date(), limit: 1, staleClaimMs })
    const [paused] = await claim(TTL)
    const [successor] = await claim(-1_000)
    expect(successor.attempts).toBe(paused.attempts + 1)

    const failure = { error: 'late', nextAttemptAt: null }
    expect(await billingRepository.markWebhookFailed(paused, failure)).toBe(false)
    expect(await billingRepository.markWebhookProcessed(paused, null)).toBe(false)
    expect(await billingRepository.releaseWebhookClaim(paused)).toBe(false)
    expect(await billingRepository.markWebhookProcessed(successor, null)).toBe(true)
    // Nor may it reopen what is finished.
    expect(await billingRepository.markWebhookFailed(successor, failure)).toBe(false)
  })

  it('hands a webhook event back without using up one of its attempts', async () => {
    await billingRepository.recordWebhookEvent({
      id: 'evt_back',
      type: 'invoice.paid',
      livemode: false,
      stripeObjectId: null,
      stripeCustomerId: 'cus_1',
      stripeCreatedAt: new Date(),
    })
    const claim = () =>
      billingRepository.claimWebhookEvents({ now: new Date(), limit: 1, staleClaimMs: TTL })
    const [first] = await claim()
    expect(await billingRepository.releaseWebhookClaim(first)).toBe(true)
    expect((await claim())[0].attempts).toBe(first.attempts)
  })
})
