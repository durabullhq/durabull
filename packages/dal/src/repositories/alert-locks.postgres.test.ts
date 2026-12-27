import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { env } from '@durabull/env'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '../db/client'
import { alertDelivery, alertEvent, organization } from '../db/schemas'
import { alertDeliveryRepository } from './alert-delivery'
import { alertEventRepository } from './alert-event'
import { alertRuleRepository } from './alert-rule'
import { redisConnectionRepository } from './redis-connection'

/**
 * Incidents that share a message are locked together, and people resolve many at once. PGlite has
 * only one connection, so this needs a real server: set DURABULL_TEST_POSTGRES_URL to a disposable
 * database.
 */
const postgresUrl = process.env.DURABULL_TEST_POSTGRES_URL
const mutableEnv = env as {
  DATABASE_URL?: string
  DATABASE_MIGRATION_URL?: string
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}
const original = { ...mutableEnv }
const ORG = `pg-alert-locks-${Date.now()}`

describe.skipIf(!postgresUrl)('alert locks on PostgreSQL', () => {
  let connectionId = ''

  beforeAll(async () => {
    mutableEnv.DATABASE_URL = postgresUrl
    mutableEnv.DATABASE_MIGRATION_URL = undefined
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = '0123456789abcdef'.repeat(4)
    await closeDb()
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: ORG, name: ORG, slug: ORG, createdAt: now, updatedAt: now })
    connectionId = (
      await redisConnectionRepository.create({
        organizationId: ORG,
        name: ORG,
        url: 'redis://localhost:6379',
      })
    ).id
  })
  afterAll(async () => {
    const db = await getDb()
    await db.delete(organization).where(sql`${organization.id} = ${ORG}`)
    await closeDb()
    Object.assign(mutableEnv, original)
  })

  async function setUp(targets = ['a@example.test']) {
    const rule = await alertRuleRepository.create({
      organizationId: ORG,
      connectionId,
      name: 'Queue stalled',
      type: 'queue_stalled',
      config: { stalledMinutes: 5 },
    })
    const ids: string[] = []
    for (const queueName of ['a', 'b', 'c', 'carrier']) {
      const event = await alertEventRepository.create({
        alertRuleId: rule.id,
        organizationId: ORG,
        connectionId,
        queueName,
        type: rule.type,
        status: 'firing',
        summary: queueName,
        firedAt: new Date(),
      })
      ids.push(event.id)
    }
    const carrierId = ids[3] ?? ''
    const announce = () =>
      alertEventRepository.announceTogether(
        { id: carrierId, organizationId: ORG },
        ids.slice(0, 3),
        { summary: 'together', context: { alsoFiredFor: 3 } },
        targets.map((target) => ({
          alertEventId: carrierId,
          organizationId: ORG,
          channelType: 'email' as const,
          target,
        }))
      )
    return { rule, ids, carrierId, announce }
  }
  type Setup = Awaited<ReturnType<typeof setUp>>

  const background = {
    'a delivery fails for good': async ({ announce, carrierId }: Setup) => {
      await announce()
      const [claim] = await alertDeliveryRepository.claimDueForEvent(carrierId)
      if (!claim?.claimedAt) throw new Error('Nothing was claimed')
      const { id, claimedAt } = claim
      return () =>
        alertDeliveryRepository.markFailed(id, {
          error: 'x',
          retryable: false,
          expectedClaimedAt: claimedAt,
        })
    },
    'a summary is announced': async ({ announce }: Setup) => announce,
    'pages are written': async ({ ids }: Setup) => {
      const rows = [...ids].reverse().map((alertEventId) => ({
        alertEventId,
        organizationId: ORG,
        target: 'destination:x',
        providerMetadata: { resolvedType: 'pagerduty' },
      }))
      return () => alertDeliveryRepository.writePagerDutyDeliveries(rows)
    },
  }
  const people = {
    'many incidents are resolved': ({ ids }: Setup) => alertEventRepository.resolveMany(ids, ORG),
    'the rule is disabled': ({ rule }: Setup) =>
      alertRuleRepository.updateIfCurrent(rule.id, ORG, { enabled: false }, rule, {
        resolveActive: true,
      }),
  }

  const waiting = async (count: number) => {
    const db = await getDb()
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(sql`pg_stat_activity`)
        .where(sql`datname = current_database() AND wait_event_type = 'Lock'`)
      if ((row?.count ?? 0) >= count) return
      await Bun.sleep(10)
    }
    throw new Error(`${count} sessions should wait for a lock`)
  }

  it('does not give the others their own message while a summary is about to be sent', async () => {
    const { carrierId, announce } = await setUp(['a@example.test', 'b@example.test'])
    await announce()
    const claims = await alertDeliveryRepository.claimDueForEvent(carrierId)
    const [lost, retried] = claims
    if (!lost?.claimedAt || !retried?.claimedAt) throw new Error('Nothing was claimed')
    await alertDeliveryRepository.markFailed(retried.id, {
      error: 'x',
      retryable: true,
      nextRetryAt: new Date(),
      expectedClaimedAt: retried.claimedAt,
    })
    const db = await getDb()
    const claimedAt = lost.claimedAt
    const running = await db.transaction(async (sender) => {
      await sender
        .update(alertDelivery)
        .set({ status: 'claimed', claimedAt: new Date() })
        .where(sql`${alertDelivery.id} = ${retried.id}`)
      const failing = alertDeliveryRepository.markFailed(lost.id, {
        error: 'x',
        retryable: false,
        expectedClaimedAt: claimedAt,
      })
      await Promise.race([failing, waiting(1)])
      return { failing }
    })
    expect(await running.failing).toBe(true)
    // The sender reads the text now. It names the others, so they must not be sent as well.
    const carrier = await alertEventRepository.findById(carrierId, ORG)
    const covered = await db
      .select({ sentAt: alertEvent.notificationSentAt })
      .from(alertEvent)
      .where(sql`${alertEvent.context}->>'announcedWith' = ${carrierId}`)
    expect(carrier?.context).toMatchObject({ alsoFiredFor: 3 })
    expect(covered.filter(({ sentAt }) => sentAt !== null)).toHaveLength(3)
  }, 20_000)

  it('opens a new incident if someone resolves the old one meanwhile', async () => {
    const { rule, ids } = await setUp()
    const db = await getDb()
    const running = await db.transaction(async (person) => {
      await person
        .update(alertEvent)
        .set({ status: 'resolved', resolvedAt: new Date() })
        .where(sql`${alertEvent.id} = ${ids[0]}`)
      const creating = alertEventRepository.createOrGetActive(
        {
          alertRuleId: rule.id,
          organizationId: ORG,
          connectionId,
          queueName: 'a',
          type: rule.type,
          summary: 'again',
          firedAt: new Date(),
        },
        { expectedRule: rule }
      )
      await Promise.race([creating, waiting(1)])
      return { creating }
    })
    const { created, event } = await running.creating
    expect(created).toBe(true)
    expect(event?.id).not.toBe(ids[0])
  }, 20_000)

  for (const [backgroundName, prepare] of Object.entries(background)) {
    for (const [peopleName, act] of Object.entries(people)) {
      it(`${peopleName} while ${backgroundName}`, async () => {
        const setup = await setUp()
        const work = await prepare(setup)
        const db = await getDb()
        // The carrier comes last on disk, which is the order of an unordered update.
        await db
          .update(alertEvent)
          .set({ updatedAt: new Date() })
          .where(sql`${alertEvent.id} = ${setup.carrierId}`)
        // Both get half way, held up by a third session.
        const running = await db.transaction(async (blocker) => {
          await blocker
            .select({ id: alertEvent.id })
            .from(alertEvent)
            .where(sql`${alertEvent.id} = ${setup.ids[1]}`)
            .for('update')
          const person = act(setup)
          await waiting(1)
          const worker = work()
          await waiting(2)
          return { results: Promise.allSettled([person, worker]) }
        })
        const failures = (await running.results).flatMap((result) =>
          result.status === 'rejected' ? [result.reason?.cause?.code ?? result.reason] : []
        )
        expect(failures).toEqual([])
        const events = await alertEventRepository.findByRule(setup.rule.id, { offset: 0, limit: 9 })
        expect(events.map(({ status }) => status)).toEqual(Array(4).fill('resolved'))
      }, 20_000)
    }
  }
})
