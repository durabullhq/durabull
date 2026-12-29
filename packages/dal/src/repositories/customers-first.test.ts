import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { env } from '@durabull/env'
import { demoOrganizationId } from '@durabull/utils/demo-account'
import { closeDb, getDb } from '../db/client'
import { alertRule } from '../db/schemas/alert-rule/schema'
import { organization } from '../db/schemas/organization/schema'
import { alertDeliveryRepository } from './alert-delivery'
import { alertEventRepository } from './alert-event'
import { alertRuleRepository } from './alert-rule'
import { redisConnectionRepository } from './redis-connection'

const settings = env as unknown as Record<string, unknown>
const original = { ...settings }
const originalDirectory = process.env.DURABULL_PGLITE_DIR
const DEMO = demoOrganizationId('1d0f')
const HOUR_MS = 60 * 60 * 1000

/** Work of one organization in every line that all organizations share. */
async function addWork(organizationId: string, count: number, at: Date) {
  const db = await getDb()
  await db
    .insert(organization)
    .values({ id: organizationId, name: organizationId, slug: organizationId, createdAt: at })
  const { id: connectionId } = await redisConnectionRepository.create({
    organizationId,
    name: 'Redis',
    url: 'redis://localhost:6379/0',
  })
  const base = { organizationId, connectionId, type: 'job_failed' as const, queueName: 'mail' }
  const rule = await alertRuleRepository.create({ ...base, name: 'Every failed job', config: {} })
  for (let index = 0; index < count; index += 1) {
    const event = { ...base, alertRuleId: rule.id, summary: 'Failed', firedAt: at }
    const firing = await alertEventRepository.create({
      ...event,
      status: 'firing',
      context: { jobId: String(index) },
    })
    await alertDeliveryRepository.enqueueMany([
      { alertEventId: firing.id, organizationId, channelType: 'email', target: 'a@example.test' },
    ])
    await alertEventRepository.create({
      ...event,
      status: 'resolved',
      context: {},
      linearResolutionSyncPending: true,
    })
    await db.insert(alertRule).values({
      ...base,
      name: `Deleted ${index}`,
      config: {},
      deletionRequestedAt: at,
      deletionRetryAt: at,
    })
  }
}

describe('work that waits in one line for all organizations', () => {
  let directory = ''

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'durabull-customers-first-'))
    await closeDb()
    process.env.DURABULL_PGLITE_DIR = directory
    Object.assign(settings, {
      DATABASE_URL: undefined,
      DURABULL_ENV_CONNECTIONS: false,
      DURABULL_REDIS_URL_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    })
    // The visitor was first, and has more than fits into any batch.
    await addWork(DEMO, 4, new Date(Date.now() - 2 * HOUR_MS))
    await addWork('customer', 1, new Date(Date.now() - HOUR_MS))
  })

  afterAll(async () => {
    await closeDb()
    Object.assign(settings, original)
    if (originalDirectory === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = originalDirectory
    await rm(directory, { recursive: true, force: true })
  })

  it.each([
    ['alerts to send', () => alertDeliveryRepository.claimDue(2)],
    [
      'incidents whose job may have completed',
      () => alertEventRepository.findFiringJobEvents({ limit: 2 }),
    ],
    ['pages and issues to close', () => alertEventRepository.findPendingLinearResolutionSync(2)],
    ['rules to delete', () => alertRuleRepository.claimDeletionRequested(2, 'claim')],
  ] as [
    string,
    () => Promise<{ organizationId: string }[]>,
  ][])('does not keep a customer waiting behind a visitor of the demo: %s', async (_, take) => {
    const owners = (await take()).map((row) => row.organizationId)
    expect(owners.sort()).toEqual(['customer', DEMO])
  })
})
