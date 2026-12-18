import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { billingRepository, closeDb, getDb, member, organization, user } from '@durabull/dal'
import { env } from '@durabull/env'
import { evaluateMcpBillingPolicy } from '../mcp/policy/mcp-billing-guard'
import { createBillingOrganizationPolicy } from './auth-policy'
import {
  isCloudStandbyBillingGuardActive,
  setBillingConfigForTests,
  shouldCheckStoredBillingProtections,
} from './config'
import {
  filterPlanAccessibleConnections,
  getEntitlement,
  invalidateEntitlementCache,
  isMemberSuspended,
  isResourceSuspended,
} from './entitlements'

const mutableEnv = env as {
  DURABULL_CLOUD?: boolean
  DURABULL_BACKGROUND_ENABLED?: boolean
  DURABULL_BILLING_ENABLED?: boolean
  DURABULL_PGLITE_DIR?: string
  DATABASE_URL?: string
}

const originalCloud = mutableEnv.DURABULL_CLOUD
const originalBackground = mutableEnv.DURABULL_BACKGROUND_ENABLED
const originalBilling = mutableEnv.DURABULL_BILLING_ENABLED
const originalPgliteDir = mutableEnv.DURABULL_PGLITE_DIR
const originalProcessPgliteDir = process.env.DURABULL_PGLITE_DIR
const originalDatabaseUrl = mutableEnv.DATABASE_URL

let tempDir: string

describe('Cloud standby read-only billing protection guards', () => {
  beforeEach(async () => {
    await closeDb()
    tempDir = mkdtempSync(join(tmpdir(), 'durabull-standby-billing-'))
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_PGLITE_DIR = tempDir
    process.env.DURABULL_PGLITE_DIR = tempDir
    mutableEnv.DURABULL_CLOUD = true
    mutableEnv.DURABULL_BACKGROUND_ENABLED = false
    mutableEnv.DURABULL_BILLING_ENABLED = false
    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
    await getDb()
  })

  afterEach(async () => {
    await closeDb()
    setBillingConfigForTests(null)
    invalidateEntitlementCache()
    mutableEnv.DURABULL_CLOUD = originalCloud
    mutableEnv.DURABULL_BACKGROUND_ENABLED = originalBackground
    mutableEnv.DURABULL_BILLING_ENABLED = originalBilling
    mutableEnv.DURABULL_PGLITE_DIR = originalPgliteDir
    if (originalProcessPgliteDir === undefined) delete process.env.DURABULL_PGLITE_DIR
    else process.env.DURABULL_PGLITE_DIR = originalProcessPgliteDir
    mutableEnv.DATABASE_URL = originalDatabaseUrl
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('blocks subscribed org deletion and enforces stored suspensions without writing entitlements', async () => {
    expect(isCloudStandbyBillingGuardActive()).toBe(true)
    expect(shouldCheckStoredBillingProtections()).toBe(true)

    const db = await getDb()
    const now = new Date()
    const orgId = 'org-standby-subscribed'
    const userId = 'user-standby-owner'
    const memberId = 'member-standby-paused'
    const connectionId = 'conn-standby-paused'

    await db.insert(user).values({
      id: userId,
      name: 'Standby Owner',
      email: 'standby-owner@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(organization).values({
      id: orgId,
      name: 'Subscribed Org',
      slug: 'subscribed-org',
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(member).values({
      id: memberId,
      organizationId: orgId,
      userId,
      role: 'owner',
      createdAt: now,
    })
    await billingRepository.upsertSubscription({
      stripeSubscriptionId: 'sub_standby_active',
      organizationId: orgId,
      stripeCustomerId: 'cus_standby_active',
      status: 'active',
      planCode: 'team',
      stripePriceId: 'price_team_monthly',
      billingInterval: 'month',
      cancelAtPeriodEnd: false,
      latestInvoicePaid: true,
      collectionMethod: 'charge_automatically',
      pauseCollection: false,
    })
    await billingRepository.setCurrentSubscription(orgId, 'sub_standby_active')
    await billingRepository.suspend(
      orgId,
      [
        { kind: 'member', resourceId: memberId },
        { kind: 'connection', resourceId: connectionId },
      ],
      'plan_limit'
    )

    // 1. Entitlement reads short-circuit in memory without writing organization_entitlement rows.
    const entitlement = await getEntitlement(orgId)
    expect(entitlement.source).toBe('self_hosted')
    expect(await billingRepository.findEntitlement(orgId)).toBeNull()

    // 2. Stored member & connection suspensions are still enforced read-only.
    expect(await isMemberSuspended(orgId, userId)).toBe(true)
    expect(await isResourceSuspended('connection', connectionId)).toBe(true)
    const accessible = await filterPlanAccessibleConnections(
      [{ id: connectionId, organizationId: orgId }],
      userId
    )
    expect(accessible).toEqual([])

    // 3. Organization policy still blocks deleting an organization with a live Stripe subscription.
    const policy = createBillingOrganizationPolicy()
    expect(policy?.beforeDeleteOrganization).toBeDefined()
    expect(policy?.afterSeatFreed).toBeUndefined()
    await expect(
      policy!.beforeDeleteOrganization!({ organizationId: orgId, userId })
    ).rejects.toThrow('Cancel this organization’s subscription')

    // 4. Standby also blocks deleting an organization with historical (canceled) billing records
    // instead of writing a billing_operator_action row.
    await billingRepository.upsertSubscription({
      stripeSubscriptionId: 'sub_standby_active',
      organizationId: orgId,
      stripeCustomerId: 'cus_standby_active',
      status: 'canceled',
      planCode: 'team',
      stripePriceId: 'price_team_monthly',
      billingInterval: 'month',
      cancelAtPeriodEnd: false,
      latestInvoicePaid: true,
      collectionMethod: 'charge_automatically',
      pauseCollection: false,
    })
    await expect(
      policy!.beforeDeleteOrganization!({ organizationId: orgId, userId })
    ).rejects.toThrow('cannot be deleted from a standby deployment')

    // 5. MCP billing guard enforces stored member, service-account, and connection suspensions in standby.
    const saId = 'sa-standby-paused'
    await billingRepository.suspend(
      orgId,
      [{ kind: 'service_account', resourceId: saId }],
      'plan_limit'
    )
    expect(
      await evaluateMcpBillingPolicy({
        principal: {
          type: 'delegated_user',
          principalId: userId,
          userId,
          organizationId: null,
        },
        operationName: 'list_queues',
        connectionId: 'conn-other',
        connectionOrganizationId: orgId,
      })
    ).toMatchObject({ allowed: false, denialReason: 'member_suspended' })

    expect(
      await evaluateMcpBillingPolicy({
        principal: {
          type: 'service_account',
          principalId: saId,
          serviceAccountId: saId,
          organizationId: orgId,
        },
        operationName: 'list_queues',
        connectionId: 'conn-other',
        connectionOrganizationId: orgId,
      })
    ).toMatchObject({ allowed: false, denialReason: 'service_account_suspended' })

    expect(
      await evaluateMcpBillingPolicy({
        principal: {
          type: 'service_account',
          principalId: 'sa-active',
          serviceAccountId: 'sa-active',
          organizationId: orgId,
        },
        operationName: 'list_queues',
        connectionId,
        connectionOrganizationId: orgId,
      })
    ).toMatchObject({ allowed: false, denialReason: 'connection_suspended' })
  })
})
