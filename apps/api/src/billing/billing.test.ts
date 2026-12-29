import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLANS } from '@durabull/billing'
import {
  alertRule,
  billingRepository,
  closeDb,
  eq,
  getDb,
  member,
  organization,
  organizationActivity,
  organizationEntitlement,
  queueHistory,
  redisConnection,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { createApiApp } from '../app'
import { AUTHLESS_ORG_ID, getAuthlessContext, resetAuthlessStateForTests } from '../lib/authless'
import { drainBackgroundTasks } from '../lib/background-tasks'
import { __redisHealthCleanupTestUtils } from '../lib/redis-health-cleanup'
import { recordPosthogForTests } from '../lib/test-posthog'
import { evaluateMcpBillingPolicy } from '../mcp/policy/mcp-billing-guard'
import { createBillingOrganizationPolicy } from './auth-policy'
import {
  CheckoutRefusedError,
  cancelCheckoutAttempt,
  canStartTrial,
  confirmCheckoutReturn,
  startCheckout,
} from './checkout'
import { type BillingConfig, setBillingConfigForTests } from './config'
import {
  getEntitlement,
  hasFeature,
  invalidateEntitlementCache,
  materializeEntitlement,
  rebalanceCapacity,
  syncStoredEnforcement,
} from './entitlements'
import {
  type BillingGateway,
  type CheckoutSessionSnapshot,
  type CreateCheckoutInput,
  type InvoiceSummary,
  type PortalFlow,
  type SubscriptionSnapshot,
  setBillingGatewayForTests,
  type WebhookEventSnapshot,
} from './gateway'
import { runEntitlementSweep } from './lifecycle'
import { reconcileOrganization } from './reconcile'
import { processWebhookInbox, receiveStripeWebhook } from './webhooks'

const TEST_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const mutableEnv = env as {
  DATABASE_URL?: string
  DURABULL_AUTHLESS?: boolean
  DURABULL_ENV_CONNECTIONS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
  DURABULL_SECRET_ENCRYPTION_KEY?: string
}
const original = { ...mutableEnv }
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
let tempDir = ''

const PRICES = {
  team: { month: 'price_team_m', year: 'price_team_y' },
  business: { month: 'price_business_m', year: 'price_business_y' },
} as const

function billingConfig(overrides: Partial<BillingConfig> = {}): Partial<BillingConfig> {
  return {
    enabled: true,
    purchasesEnabled: true,
    trialsEnabled: true,
    appBaseUrl: 'https://app.example.test',
    stripe: {
      secretKey: 'sk_test_x',
      webhookSecret: 'whsec_x',
      portalConfigurationId: null,
      paymentMethodConfigurationId: null,
      livemode: false,
    },
    prices: new Map([
      [
        'price_team_m',
        { planCode: 'team', interval: 'month', catalogVersion: 'test', purchasable: true },
      ],
      [
        'price_team_y',
        { planCode: 'team', interval: 'year', catalogVersion: 'test', purchasable: true },
      ],
      [
        'price_business_m',
        { planCode: 'business', interval: 'month', catalogVersion: 'test', purchasable: true },
      ],
      [
        'price_business_y',
        { planCode: 'business', interval: 'year', catalogVersion: 'test', purchasable: true },
      ],
    ]),
    purchasePrices: PRICES,
    enterpriseProductIds: new Set(),
    ...overrides,
  }
}

/** In-memory Stripe stand-in: subscriptions per customer, signed events by id. */
class FakeGateway implements BillingGateway {
  customers = new Map<string, string>()
  subscriptions = new Map<string, SubscriptionSnapshot[]>()
  sessions = new Map<string, CheckoutSessionSnapshot>()
  events = new Map<string, WebhookEventSnapshot>()
  checkoutCalls: CreateCheckoutInput[] = []
  private counter = 0

  async createCustomer(input: { organizationId: string }) {
    const existing = this.customers.get(input.organizationId)
    if (existing) return { id: existing, livemode: false }
    const id = `cus_${++this.counter}`
    this.customers.set(input.organizationId, id)
    return { id, livemode: false }
  }
  async createCheckoutSession(input: CreateCheckoutInput) {
    this.checkoutCalls.push(input)
    const session: CheckoutSessionSnapshot = {
      id: `cs_${++this.counter}`,
      status: 'open',
      url: `https://checkout.stripe.test/${this.counter}`,
      customerId: input.customerId,
      subscriptionId: null,
      organizationId: input.organizationId,
      expiresAt: input.expiresAt,
    }
    this.sessions.set(session.id, session)
    return session
  }
  async retrieveCheckoutSession(id: string) {
    return this.sessions.get(id) ?? null
  }
  async expireCheckoutSession(id: string) {
    const session = this.sessions.get(id)
    // Stripe refuses to expire one that is complete.
    if (session?.status === 'open') this.sessions.set(id, { ...session, status: 'expired' })
  }
  portalCalls: Array<{ customerId: string; returnUrl: string; flow?: PortalFlow | null }> = []
  invoices = new Map<string, InvoiceSummary[]>()
  failInvoices = false
  async createPortalSession(input: {
    customerId: string
    returnUrl: string
    flow?: PortalFlow | null
  }) {
    this.portalCalls.push(input)
    return { url: 'https://billing.stripe.test/portal' }
  }
  async listInvoices(customerId: string, limit: number) {
    if (this.failInvoices) throw new Error('stripe unavailable')
    return (this.invoices.get(customerId) ?? []).slice(0, limit)
  }
  async listCustomerSubscriptions(customerId: string) {
    return this.subscriptions.get(customerId) ?? []
  }
  async constructWebhookEvent(_raw: string, signature: string) {
    const event = this.events.get(signature)
    if (!event) throw new Error('bad signature')
    return event
  }

  setSubscription(customerId: string, overrides: Partial<SubscriptionSnapshot>) {
    const now = Date.now()
    const snapshot: SubscriptionSnapshot = {
      id: 'sub_1',
      customerId,
      status: 'active',
      priceId: PRICES.team.month,
      productId: 'prod_team',
      itemId: 'si_1',
      interval: 'month',
      currentPeriodStart: new Date(now - 86_400_000),
      currentPeriodEnd: new Date(now + 29 * 86_400_000),
      cancelAtPeriodEnd: false,
      cancelAt: null,
      canceledAt: null,
      endedAt: null,
      trialStart: null,
      trialEnd: null,
      collectionMethod: 'charge_automatically',
      pauseCollection: false,
      created: new Date(now - 86_400_000),
      latestInvoice: {
        id: 'in_1',
        status: 'paid',
        amountDue: 900,
        billingReason: 'subscription_create',
        periodEnd: null,
      },
      organizationId: null,
      ...overrides,
    }
    const list = (this.subscriptions.get(customerId) ?? []).filter((s) => s.id !== snapshot.id)
    this.subscriptions.set(customerId, [...list, snapshot])
  }
}

let gateway: FakeGateway

// Response bodies in these tests are asserted structurally.
// biome-ignore lint/suspicious/noExplicitAny: test helper for JSON assertions
type Json = any
async function json(response: Response): Promise<Json> {
  return response.json()
}

async function bindCustomer(organizationId: string): Promise<string> {
  const { id } = await gateway.createCustomer({ organizationId })
  await billingRepository.bindAccount({
    organizationId,
    stripeCustomerId: id,
    livemode: false,
    billingContactUserId: null,
  })
  return id
}

async function subscribe(organizationId: string, overrides: Partial<SubscriptionSnapshot> = {}) {
  const customerId =
    (await billingRepository.findAccount(organizationId))?.stripeCustomerId ??
    (await bindCustomer(organizationId))
  gateway.setSubscription(customerId, overrides)
  await reconcileOrganization(organizationId, { reason: 'test' })
  invalidateEntitlementCache()
}

async function createApp() {
  const { app } = await createApiApp({
    enableLogging: false,
    enforceBillingDeploymentSafety: false,
  })
  return app
}

async function createConnection(app: Awaited<ReturnType<typeof createApp>>, name: string) {
  return app.request('/api/connections', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, url: 'redis://localhost:6379' }),
  })
}

describe('Cloud billing', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'durabull-billing-api-'))
    process.env.DURABULL_PGLITE_DIR = tempDir
    delete process.env.DATABASE_URL
    mutableEnv.DATABASE_URL = undefined
    mutableEnv.DURABULL_AUTHLESS = true
    mutableEnv.DURABULL_ENV_CONNECTIONS = false
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY
    mutableEnv.DURABULL_SECRET_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY
    resetAuthlessStateForTests()
    await closeDb()
    gateway = new FakeGateway()
    setBillingGatewayForTests(gateway)
    setBillingConfigForTests(billingConfig())
    invalidateEntitlementCache()
    await getAuthlessContext()
  })

  afterEach(async () => {
    setBillingConfigForTests(null)
    setBillingGatewayForTests(null)
    invalidateEntitlementCache()
    resetAuthlessStateForTests()
    await closeDb()
    Object.assign(mutableEnv, original)
    if (originalPgliteDir) process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    else delete process.env.DURABULL_PGLITE_DIR
    if (tempDir) await rm(tempDir, { recursive: true, force: true })
  })

  it('keeps every local feature available when billing is disabled (self-hosted)', async () => {
    setBillingConfigForTests({ enabled: false })
    const app = await createApp()
    for (const name of ['a', 'b', 'c']) {
      expect((await createConnection(app, name)).status).toBe(201)
    }
    const entitlement = await getEntitlement(AUTHLESS_ORG_ID)
    expect(entitlement.planCode).toBe('self_hosted')
    const billing = await json(await app.request('/api/billing'))
    expect(billing.enabled).toBe(false)
  })

  it('returns the documented 409 when a Free organization exceeds its connection limit', async () => {
    const app = await createApp()
    expect((await createConnection(app, 'primary')).status).toBe(201)
    const response = await createConnection(app, 'second')
    expect(response.status).toBe(409)
    const body = await json(response)
    expect(body).toMatchObject({
      code: 'plan_limit_reached',
      limit: 'connections.enabled',
      usage: 1,
      allowed: 1,
      requiredPlan: 'team',
    })
  })

  it('does not count a disabled connection and blocks enabling beyond the limit', async () => {
    const app = await createApp()
    await createConnection(app, 'primary')
    const disabled = await app.request('/api/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'spare', url: 'redis://localhost:6379', enabled: false }),
    })
    expect(disabled.status).toBe(201)
    const { connection } = await json(disabled)
    const enable = await app.request(`/api/connections/${connection.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(enable.status).toBe(409)
    const operational = await app.request(`/api/c/${connection.id}/queues/emails/jobs/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobIds: ['1'] }),
    })
    expect(operational.status).toBe(409)
    expect((await json(operational)).code).toBe('connection_disabled')
  })

  it('rejects premium routes on the server even when the client is modified', async () => {
    const app = await createApp()
    const created = await createConnection(app, 'primary')
    const { connection } = await json(created)

    const bulk = await app.request(`/api/c/${connection.id}/queues/emails/jobs/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statuses: ['failed'] }),
    })
    expect(bulk.status).toBe(403)
    expect(await json(bulk)).toMatchObject({
      code: 'feature_not_entitled',
      feature: 'jobs.bulk_recovery',
      requiredPlan: 'team',
    })

    const bulkPromote = await app.request(`/api/c/${connection.id}/queues/emails/jobs/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobIds: ['1', '2'] }),
    })
    expect(bulkPromote.status).toBe(403)
    expect((await json(bulkPromote)).feature).toBe('jobs.bulk_recovery')

    const webhook = await app.request('/api/alerts/destinations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'webhook', name: 'hook', url: 'https://hooks.example.com/x' }),
    })
    expect(webhook.status).toBe(403)
    expect((await json(webhook)).feature).toBe('alerts.webhook')

    const createPagerDuty = () =>
      app.request('/api/alerts/destinations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'pagerduty',
          name: 'on-call',
          routingKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
          config: { region: 'us' },
        }),
      })
    const pagerDuty = await createPagerDuty()
    expect(pagerDuty.status).toBe(403)
    expect(await json(pagerDuty)).toMatchObject({
      code: 'feature_not_entitled',
      feature: 'alerts.pagerduty',
      requiredPlan: 'team',
    })
    await subscribe(AUTHLESS_ORG_ID)
    expect((await createPagerDuty()).status).toBe(201)
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })

    const serviceAccount = await app.request('/api/service-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ci', scopes: ['mcp:jobs:read'] }),
    })
    expect(serviceAccount.status).toBe(403)
  })

  it('unlocks Team only from reconciled Stripe state and keeps organizations separate', async () => {
    const db = await getDb()
    const now = new Date()
    await db
      .insert(organization)
      .values({ id: 'other-org', name: 'Other', slug: 'other', createdAt: now, updatedAt: now })

    await subscribe(AUTHLESS_ORG_ID)
    expect((await getEntitlement(AUTHLESS_ORG_ID)).planCode).toBe('team')
    expect((await getEntitlement('other-org')).planCode).toBe('free')

    const app = await createApp()
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      expect((await createConnection(app, name)).status).toBe(201)
    }
    expect((await createConnection(app, 'f')).status).toBe(409)

    const serviceAccount = await app.request('/api/service-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ci', scopes: ['mcp:jobs:read'] }),
    })
    expect(serviceAccount.status).toBe(201)
    expect((await json(serviceAccount)).token).toStartWith('dbsa_')
    const second = await app.request('/api/service-accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ci-2', scopes: ['mcp:jobs:read'] }),
    })
    expect(second.status).toBe(409)
  })

  it('never unlocks an unpaid upgrade and keeps the last paid plan in grace', async () => {
    await subscribe(AUTHLESS_ORG_ID)
    await subscribe(AUTHLESS_ORG_ID, {
      priceId: PRICES.business.month,
      latestInvoice: {
        id: 'in_2',
        status: 'open',
        amountDue: 2000,
        billingReason: 'subscription_update',
        periodEnd: null,
      },
    })
    const pending = await getEntitlement(AUTHLESS_ORG_ID)
    expect(pending.planCode).toBe('team')
    expect(pending.subscribedPlanCode).toBe('business')

    await subscribe(AUTHLESS_ORG_ID, {
      priceId: PRICES.team.month,
      status: 'past_due',
      latestInvoice: {
        id: 'in_3',
        status: 'open',
        amountDue: 900,
        billingReason: 'subscription_cycle',
        periodEnd: null,
      },
    })
    const grace = await getEntitlement(AUTHLESS_ORG_ID)
    expect(grace.planCode).toBe('team')
    expect(grace.source).toBe('payment_grace')
    expect(grace.graceExpiresAt).not.toBeNull()
  })

  it('converges with duplicate and out-of-order webhook deliveries', async () => {
    const customerId = await bindCustomer(AUTHLESS_ORG_ID)
    const event = (id: string, type: string): WebhookEventSnapshot => ({
      id,
      type,
      livemode: false,
      created: new Date(),
      objectId: 'sub_1',
      customerId,
      organizationId: AUTHLESS_ORG_ID,
    })
    gateway.events.set('sig-created', event('evt_created', 'customer.subscription.created'))
    gateway.events.set('sig-deleted', event('evt_deleted', 'customer.subscription.deleted'))

    // Stripe's current state is "canceled", whatever order events arrive in.
    gateway.setSubscription(customerId, { status: 'canceled', endedAt: new Date() })
    expect((await receiveStripeWebhook('{}', 'sig-deleted')).duplicate).toBe(false)
    expect((await receiveStripeWebhook('{}', 'sig-created')).duplicate).toBe(false)
    expect((await receiveStripeWebhook('{}', 'sig-created')).duplicate).toBe(true)
    await expect(receiveStripeWebhook('{}', 'forged')).rejects.toThrow('Invalid Stripe signature.')

    const result = await processWebhookInbox()
    expect(result).toEqual({ processed: 2, failed: 0 })
    invalidateEntitlementCache()
    expect((await getEntitlement(AUTHLESS_ORG_ID)).planCode).toBe('free')
  })

  it('creates at most one Checkout attempt for concurrent owners and refuses a second subscription', async () => {
    const input = {
      organizationId: AUTHLESS_ORG_ID,
      organizationName: 'Authless',
      organizationSlug: 'authless',
      user: { id: 'authless-user', email: 'admin@localhost', emailVerified: true },
      planCode: 'team' as const,
      interval: 'month' as const,
      trial: false,
    }
    const [first, second] = await Promise.all([startCheckout(input), startCheckout(input)])
    expect(gateway.checkoutCalls).toHaveLength(1)
    expect(first.url).toBe(second.url)

    await subscribe(AUTHLESS_ORG_ID)
    let refused: unknown = null
    try {
      await startCheckout({ ...input, planCode: 'business' })
    } catch (error) {
      refused = error
    }
    expect(refused).toBeInstanceOf(CheckoutRefusedError)
    expect((refused as CheckoutRefusedError).reason).toBe('subscription_exists')
  })

  it.each([
    ['comes back after paying', (id: string) => confirmCheckoutReturn(AUTHLESS_ORG_ID, id)],
    ['presses Back after paying', () => cancelCheckoutAttempt(AUTHLESS_ORG_ID)],
  ])('records who paid as the person the browser identifies: %s', async (_, comeBack) => {
    const posthog = recordPosthogForTests()
    try {
      await startCheckout({
        organizationId: AUTHLESS_ORG_ID,
        organizationName: 'Authless',
        organizationSlug: 'authless',
        user: { id: 'authless-user', email: 'admin@localhost', emailVerified: true },
        planCode: 'team',
        interval: 'year',
        trial: false,
      })
      const [session] = gateway.sessions.values()
      if (!session) throw new Error('No session')
      const purchases = async () => {
        await Bun.sleep(20)
        return posthog.sent.filter(({ event }) => event === 'user_checkout_completed')
      }
      await confirmCheckoutReturn(AUTHLESS_ORG_ID, session.id)
      expect(await purchases()).toHaveLength(0)

      gateway.sessions.set(session.id, { ...session, status: 'complete' })
      expect(await comeBack(session.id)).toEqual({ status: 'complete' })
      expect(await purchases()).toMatchObject([
        {
          properties: {
            distinct_id: 'authless-user',
            plan: 'team',
            billing_interval: 'year',
            trial: false,
          },
        },
      ])
    } finally {
      posthog.stop()
    }
  })

  it('starts a Business trial without a card once per organization', async () => {
    const input = {
      organizationId: AUTHLESS_ORG_ID,
      organizationName: 'Authless',
      organizationSlug: 'authless',
      user: { id: 'authless-user', email: 'admin@localhost', emailVerified: true },
      planCode: 'business' as const,
      interval: 'month' as const,
      trial: true,
    }
    await startCheckout(input)
    expect(gateway.checkoutCalls[0]?.trialDays).toBe(14)
    await subscribe(AUTHLESS_ORG_ID, {
      status: 'trialing',
      priceId: PRICES.business.month,
      trialStart: new Date(),
      trialEnd: new Date(Date.now() + 14 * 86_400_000),
      latestInvoice: {
        id: 'in_t',
        status: 'paid',
        amountDue: 0,
        billingReason: 'subscription_create',
        periodEnd: null,
      },
    })
    const trial = await getEntitlement(AUTHLESS_ORG_ID)
    expect(trial.planCode).toBe('business')
    expect(trial.source).toBe('trial')

    // Trial ends without a payment method: Stripe cancels; Free applies.
    await subscribe(AUTHLESS_ORG_ID, {
      status: 'canceled',
      priceId: PRICES.business.month,
      trialStart: new Date(Date.now() - 15 * 86_400_000),
      trialEnd: new Date(Date.now() - 86_400_000),
      endedAt: new Date(),
    })
    expect((await getEntitlement(AUTHLESS_ORG_ID)).planCode).toBe('free')
    await expect(startCheckout(input)).rejects.toBeInstanceOf(CheckoutRefusedError)
  })

  it('suspends excess resources reversibly after the adjustment window and restores on upgrade', async () => {
    await subscribe(AUTHLESS_ORG_ID)
    const app = await createApp()
    for (const name of ['a', 'b', 'c']) await createConnection(app, name)

    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    const windowed = await getEntitlement(AUTHLESS_ORG_ID, { fresh: true })
    expect(windowed.capacityAdjustmentExpiresAt).not.toBeNull()
    expect((await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).length).toBe(0)
    // New creation is blocked during the window.
    expect((await createConnection(app, 'd')).status).toBe(409)

    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    const suspended = await billingRepository.listSuspensions(AUTHLESS_ORG_ID)
    expect(suspended.filter((s) => s.resourceKind === 'connection')).toHaveLength(2)

    const listed = await json(await app.request('/api/connections'))
    expect(listed.connections.filter((c: { suspended: boolean }) => c.suspended)).toHaveLength(2)

    await subscribe(AUTHLESS_ORG_ID, { id: 'sub_2', status: 'active' })
    expect((await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).length).toBe(0)
  })

  it('protects only the founding owner when seats are over the limit', async () => {
    const db = await getDb()
    const now = Date.now()
    for (let i = 0; i < 3; i += 1) {
      const userId = `extra-owner-${i}`
      await db.insert(user).values({
        id: userId,
        name: `Owner ${i}`,
        email: `${userId}@example.com`,
        emailVerified: true,
        createdAt: new Date(now + i),
        updatedAt: new Date(now + i),
      })
      await db.insert(member).values({
        id: `${userId}-member`,
        organizationId: AUTHLESS_ORG_ID,
        userId,
        role: 'owner',
        createdAt: new Date(now + 1000 + i),
      })
    }
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(now + 8 * 86_400_000),
    })
    const suspendedMembers = (await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).filter(
      (s) => s.resourceKind === 'member'
    )
    // Free has one seat: the founding owner keeps it, every promoted owner is suspended.
    expect(suspendedMembers).toHaveLength(3)
  })

  it('stops enforcing stored limits once billing is turned off', async () => {
    const app = await createApp()
    await createConnection(app, 'a')
    expect((await createConnection(app, 'b')).status).toBe(409)

    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
    expect(await syncStoredEnforcement()).toBe(1)
    // The capacity trigger no longer rejects, even before the organization is re-materialized.
    expect((await createConnection(app, 'b')).status).toBe(201)
  })

  it('never re-enforces limits when an operator materializes with billing off', async () => {
    const app = await createApp()
    await downgradeWithTwoConnections(app)
    expect((await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).length).toBeGreaterThan(0)

    // billing-ops reconcile / override / contract after billing is turned off.
    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
    const row = await materializeEntitlement(AUTHLESS_ORG_ID, { reason: 'operator' })
    expect(row.enforced).toBe(false)
    expect(await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).toEqual([])
    expect((await createConnection(app, 'third')).status).toBe(201)
  })

  it('keeps alert rules on connections that stay active when trimming to the plan', async () => {
    await subscribe(AUTHLESS_ORG_ID)
    const app = await createApp()
    const oldest = (await json(await createConnection(app, 'oldest'))).connection
    const newer = (await json(await createConnection(app, 'newer'))).connection
    const db = await getDb()
    const rule = (connectionId: string, name: string, offset: number) => ({
      organizationId: AUTHLESS_ORG_ID,
      connectionId,
      name,
      type: 'job_failed' as const,
      config: {},
      createdAt: new Date(Date.now() - 86_400_000 + offset),
    })
    // The newer connection's rules are older, so plain oldest-first would keep them.
    await db
      .insert(alertRule)
      .values([
        rule(newer.id, 'n1', 0),
        rule(newer.id, 'n2', 1),
        rule(newer.id, 'n3', 2),
        rule(oldest.id, 'o1', 3),
      ])

    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    const suspensions = await billingRepository.listSuspensions(AUTHLESS_ORG_ID)
    const suspendedRules = new Set(
      suspensions.filter((s) => s.resourceKind === 'alert_rule').map((s) => s.resourceId)
    )
    const rules = await db.select().from(alertRule)
    const keptOnLiveConnection = rules.filter(
      (r) => r.connectionId === oldest.id && !suspendedRules.has(r.id)
    )
    expect(keptOnLiveConnection).toHaveLength(1)
  })

  it('keeps collected history for the recovery window when billing is turned back on', async () => {
    await materializeEntitlement(AUTHLESS_ORG_ID, { reason: 'test' })
    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
    expect(await syncStoredEnforcement()).toBe(1)

    setBillingConfigForTests(billingConfig())
    invalidateEntitlementCache()
    const enforced = await materializeEntitlement(AUTHLESS_ORG_ID, { reason: 'test' })
    expect(enforced.historyRetentionFloorExpiresAt).not.toBeNull()
  })

  it('re-enforces rows stored while billing was off on the next sweep', async () => {
    await materializeEntitlement(AUTHLESS_ORG_ID, { reason: 'test' })
    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
    expect(await syncStoredEnforcement()).toBe(1)
    expect((await billingRepository.findEntitlement(AUTHLESS_ORG_ID))?.enforced).toBe(false)

    // Billing back on: no request touches the organization, the sweep does.
    setBillingConfigForTests(billingConfig())
    invalidateEntitlementCache()
    await runEntitlementSweep()
    expect((await billingRepository.findEntitlement(AUTHLESS_ORG_ID))?.enforced).toBe(true)
  })

  it('stops premium deliveries and MCP writes after a downgrade', async () => {
    await subscribe(AUTHLESS_ORG_ID)
    expect(await hasFeature(AUTHLESS_ORG_ID, 'alerts.webhook')).toBe(true)
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    expect(await hasFeature(AUTHLESS_ORG_ID, 'alerts.webhook')).toBe(false)

    const write = await evaluateMcpBillingPolicy({
      principal: {
        type: 'delegated_user',
        principalId: 'authless-user',
        userId: 'authless-user',
        organizationId: null,
      },
      operationName: 'retry_job',
      connectionId: null,
      connectionOrganizationId: AUTHLESS_ORG_ID,
    })
    expect(write.allowed).toBe(false)
    const read = await evaluateMcpBillingPolicy({
      principal: {
        type: 'delegated_user',
        principalId: 'authless-user',
        userId: 'authless-user',
        organizationId: null,
      },
      operationName: 'list_queues',
      connectionId: null,
      connectionOrganizationId: AUTHLESS_ORG_ID,
    })
    expect(read.allowed).toBe(true)
  })

  it('clamps history to the plan window over HTTP', async () => {
    const app = await createApp()
    const { connection } = await json(await createConnection(app, 'primary'))
    const response = await app.request(
      `/api/c/${connection.id}/metrics/redis-health?windowMinutes=43200&targetPoints=30`
    )
    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body.rangeClamped).toBe(true)
    expect(body.planHistoryDays).toBe(PLANS.free.limits['history.redis_health_days'])
  })

  it('gives queue history the same window and offers week-over-week from Team on', async () => {
    const app = await createApp()
    const { connection } = await json(await createConnection(app, 'primary'))
    const read = async (path: string) => {
      const response = await app.request(
        `/api/c/${connection.id}/${path}?windowMinutes=10080&compare=true`
      )
      expect(response.status).toBe(200)
      return json(response)
    }
    // An encoded slash and other odd characters belong to the queue name.
    const paths = ['metrics/queue-history', `queues/${encodeURIComponent('a/b ünï?')}/history`]
    for (const path of paths) {
      const free = await read(path)
      expect(free).toMatchObject({ rangeClamped: true, planHistoryDays: 1, retentionDays: 1 })
      expect(Date.parse(free.range.from)).toBeGreaterThan(Date.now() - 25 * 60 * 60 * 1000)
      expect(free.previous).toMatchObject({ available: false, reason: 'plan', requiredDays: 14 })
    }
    await subscribe(AUTHLESS_ORG_ID)
    invalidateEntitlementCache()
    for (const path of paths) {
      const team = await read(path)
      expect(team).toMatchObject({ rangeClamped: false, planHistoryDays: 14 })
      expect(team.previous).toMatchObject({ available: true, offsetDays: 7 })
    }
  })

  it('keeps queue history as long as the plan, and a week longer after a downgrade', async () => {
    const app = await createApp()
    const { connection } = await json(await createConnection(app, 'primary'))
    const hoursAgo = (hours: number) =>
      new Date(Math.floor(Date.now() / 3_600_000 - hours) * 3_600_000)
    const db = await getDb()
    const store = (hours: number) =>
      db.insert(queueHistory).values({
        connectionId: connection.id,
        resolutionMinutes: 60,
        capturedAt: hoursAgo(hours),
        source: 'test',
        queueCount: 0,
        sampledQueues: 0,
        waiting: 0,
        delayed: 0,
        active: 0,
        failed: 0,
        queues: {},
      })
    const ages = async () =>
      (await db.select().from(queueHistory))
        .map((row) => Math.round((hoursAgo(0).getTime() - row.capturedAt.getTime()) / 3_600_000))
        .sort((a, b) => a - b)
    for (const hours of [2, 72, 24 * 20]) await store(hours)

    await subscribe(AUTHLESS_ORG_ID)
    invalidateEntitlementCache()
    await __redisHealthCleanupTestUtils.runRedisHealthCleanup()
    expect(await ages()).toEqual([2, 72])

    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    invalidateEntitlementCache()
    await __redisHealthCleanupTestUtils.runRedisHealthCleanup()
    expect(await ages()).toEqual([2, 72])

    await db
      .update(organizationEntitlement)
      .set({ historyRetentionFloorDays: null, historyRetentionFloorExpiresAt: null })
    invalidateEntitlementCache()
    await __redisHealthCleanupTestUtils.runRedisHealthCleanup()
    expect(await ages()).toEqual([2])
  })

  it('enforces seat reservations at the auth-plugin boundary', async () => {
    const policy = createBillingOrganizationPolicy()
    expect(policy).toBeDefined()
    // The authless owner already uses Free's single seat.
    await expect(
      policy?.beforeCreateInvitation?.({
        organizationId: AUTHLESS_ORG_ID,
        email: 'new@example.com',
        role: 'member',
      })
    ).rejects.toMatchObject({ status: 'CONFLICT', body: { code: 'plan_limit_reached' } })
  })

  it('assigns the viewer role only on plans that have it', async () => {
    const policy = createBillingOrganizationPolicy()
    const invite = (role: string) =>
      policy?.beforeCreateInvitation?.({
        organizationId: AUTHLESS_ORG_ID,
        email: 'new@example.com',
        role,
      })
    const change = (previousRole: string, role: string) =>
      policy?.beforeUpdateMemberRole?.({ organizationId: AUTHLESS_ORG_ID, previousRole, role })
    const refusal = {
      status: 'FORBIDDEN',
      body: {
        code: 'feature_not_entitled',
        feature: 'members.viewer_role',
        requiredPlan: 'business',
      },
    }

    await subscribe(AUTHLESS_ORG_ID)
    await expect(invite('viewer')).rejects.toMatchObject(refusal)
    await expect(change('member', 'viewer')).rejects.toMatchObject(refusal)
    await expect(invite('member')).resolves.toBeUndefined()

    await subscribe(AUTHLESS_ORG_ID, { priceId: PRICES.business.month })
    await expect(invite('viewer')).resolves.toBeUndefined()
    await expect(change('member', 'viewer')).resolves.toBeUndefined()

    // After a downgrade an existing viewer can be given another role, not made anew.
    await subscribe(AUTHLESS_ORG_ID, { priceId: PRICES.team.month })
    await expect(change('viewer', 'viewer')).resolves.toBeUndefined()
    await expect(change('viewer', 'member')).resolves.toBeUndefined()
    await expect(change('member', 'viewer')).rejects.toMatchObject(refusal)
  })

  it('lists a changed plan in the activity log once, as something Durabull did', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await subscribe(AUTHLESS_ORG_ID)
    await subscribe(AUTHLESS_ORG_ID, { priceId: PRICES.business.month })
    await reconcileOrganization(AUTHLESS_ORG_ID, { reason: 'test' })
    await drainBackgroundTasks()
    const entries = await (await getDb()).select().from(organizationActivity)
    const changes = entries.filter((entry) => entry.action === 'billing.plan_changed')
    expect(changes.at(-1)).toMatchObject({
      source: 'system',
      actorId: null,
      detail: { from: 'team', to: 'business' },
    })
    expect(changes.filter((entry) => entry.detail?.to === 'business')).toHaveLength(1)
  })

  it('gives existing Business subscribers a feature added by a new catalog version', async () => {
    await subscribe(AUTHLESS_ORG_ID, { priceId: PRICES.business.month })
    const db = await getDb()
    await db
      .update(organizationEntitlement)
      .set({ catalogVersion: '2026-11-12', features: ['mcp.write'] })
      .where(eq(organizationEntitlement.organizationId, AUTHLESS_ORG_ID))
    invalidateEntitlementCache()
    const entitlement = await getEntitlement(AUTHLESS_ORG_ID)
    expect(entitlement.features).toContain('members.viewer_role')
  })

  it('tells an invitee who to ask when the organization is above its seat limit', async () => {
    const policy = createBillingOrganizationPolicy()
    const accept = () =>
      policy?.beforeAcceptInvitation?.({
        organizationId: AUTHLESS_ORG_ID,
        invitationId: 'pending-invitation',
        userId: 'invitee',
      })
    // At the limit the reservation already exists, so acceptance goes through.
    await expect(accept()).resolves.toBeUndefined()

    // A second member from the Team period leaves Free's single seat oversubscribed.
    await subscribe(AUTHLESS_ORG_ID)
    const db = await getDb()
    await db.insert(user).values({
      id: 'second-member',
      name: 'Second member',
      email: 'second-member@example.com',
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    await db.insert(member).values({
      id: 'second-member-row',
      organizationId: AUTHLESS_ORG_ID,
      userId: 'second-member',
      role: 'member',
      createdAt: new Date(),
    })
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    invalidateEntitlementCache()

    // Not the owner's upgrade prompt: the invitee cannot change the plan.
    await expect(accept()).rejects.toMatchObject({
      status: 'CONFLICT',
      body: { code: 'invitation_seat_unavailable' },
    })
  })

  /** Team organization with two connections, then moved to Free with the window already over. */
  async function downgradeWithTwoConnections(app: Awaited<ReturnType<typeof createApp>>) {
    await subscribe(AUTHLESS_ORG_ID)
    const first = (await json(await createConnection(app, 'first'))).connection
    const second = (await json(await createConnection(app, 'second'))).connection
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    invalidateEntitlementCache()
    return { first, second }
  }

  async function suspendedIdsOf(kind: string): Promise<string[]> {
    return (await billingRepository.listSuspensions(AUTHLESS_ORG_ID))
      .filter((s) => s.resourceKind === kind)
      .map((s) => s.resourceId)
  }

  it('answers what the organization may use from one small endpoint', async () => {
    const app = await createApp()
    await createConnection(app, 'primary')
    const entitlement = await json(await app.request('/api/billing/entitlement'))
    expect(entitlement).toMatchObject({
      enabled: true,
      enforced: true,
      planCode: 'free',
      planName: 'Free',
      features: [],
      canManageBilling: true,
      suspended: [],
      subscription: null,
    })
    expect(entitlement.limits['connections.enabled']).toBe(1)
    expect(entitlement.usage['connections.enabled']).toBe(1)

    await subscribe(AUTHLESS_ORG_ID)
    const team = await json(await app.request('/api/billing/entitlement'))
    expect(team.planCode).toBe('team')
    expect(team.features).toContain('jobs.bulk_recovery')
    expect(team.subscription).toMatchObject({
      status: 'active',
      planCode: 'team',
      interval: 'month',
    })

    setBillingConfigForTests({ enabled: false })
    invalidateEntitlementCache()
    expect(await json(await app.request('/api/billing/entitlement'))).toEqual({
      enabled: false,
      planCode: 'self_hosted',
    })
  })

  it('offers the free trial only while Checkout would accept it', async () => {
    const app = await createApp()
    const offered = async () =>
      (await json(await app.request('/api/billing/entitlement'))).trialOfferDays
    expect(await offered()).toBe(14)
    expect((await json(await app.request('/api/billing'))).trialEligible).toBe(true)

    // The organization has had a subscription before, so it is no longer new.
    await subscribe(AUTHLESS_ORG_ID)
    expect(await offered()).toBeNull()
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    invalidateEntitlementCache()
    expect(await offered()).toBeNull()
    expect((await json(await app.request('/api/billing'))).trialEligible).toBe(false)
  })

  it('offers no trial to an unverified email or while trials or purchases are off', async () => {
    const owner = { id: 'authless-user', emailVerified: true }
    expect(await canStartTrial(AUTHLESS_ORG_ID, owner)).toBe(true)
    expect(await canStartTrial(AUTHLESS_ORG_ID, { ...owner, emailVerified: false })).toBe(false)
    const { getBillingConfig } = await import('./config')
    const config = getBillingConfig()
    setBillingConfigForTests({ ...config, trialsEnabled: false })
    expect(await canStartTrial(AUTHLESS_ORG_ID, owner)).toBe(false)
    setBillingConfigForTests({ ...config, purchasesEnabled: false })
    expect(await canStartTrial(AUTHLESS_ORG_ID, owner)).toBe(false)
  })

  it('lists the organization’s invoices for the owner and survives a Stripe failure', async () => {
    const app = await createApp()
    // No Stripe customer yet: an empty list, not an error.
    expect(await json(await app.request('/api/billing/invoices'))).toEqual({ invoices: [] })

    const customerId = await bindCustomer(AUTHLESS_ORG_ID)
    gateway.invoices.set(customerId, [
      {
        id: 'in_2',
        number: 'DURA-0002',
        status: 'open',
        total: 900,
        amountDue: 900,
        currency: 'usd',
        created: new Date('2026-11-01T00:00:00Z'),
        hostedInvoiceUrl: 'https://invoice.stripe.test/in_2',
        invoicePdf: 'https://invoice.stripe.test/in_2.pdf',
      },
      {
        id: 'in_1',
        number: 'DURA-0001',
        status: 'paid',
        total: 900,
        amountDue: 0,
        currency: 'usd',
        created: new Date('2026-10-01T00:00:00Z'),
        hostedInvoiceUrl: 'https://invoice.stripe.test/in_1',
        invoicePdf: null,
      },
    ])
    const { invoices } = await json(await app.request('/api/billing/invoices'))
    expect(invoices).toHaveLength(2)
    expect(invoices[0]).toEqual({
      id: 'in_2',
      number: 'DURA-0002',
      status: 'open',
      total: 900,
      amountDue: 900,
      currency: 'usd',
      created: '2026-11-01T00:00:00.000Z',
      hostedInvoiceUrl: 'https://invoice.stripe.test/in_2',
      invoicePdf: 'https://invoice.stripe.test/in_2.pdf',
    })

    gateway.failInvoices = true
    const failed = await app.request('/api/billing/invoices')
    expect(failed.status).toBe(502)
    expect((await json(failed)).code).toBe('invoices_unavailable')
  })

  it('opens the Customer Portal on the screen the owner asked for', async () => {
    const app = await createApp()
    const portal = (body: unknown) =>
      app.request('/api/billing/portal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    // No Stripe customer: a clear refusal rather than a broken link.
    const none = await portal({})
    expect(none.status).toBe(400)
    expect((await json(none)).code).toBe('no_billing_account')

    await subscribe(AUTHLESS_ORG_ID)
    const lastFlow = () => gateway.portalCalls.at(-1)?.flow ?? null

    // An old client that posts no body still gets the portal home.
    expect((await app.request('/api/billing/portal', { method: 'POST' })).status).toBe(200)
    expect(lastFlow()).toBeNull()

    await portal({ intent: 'change_plan', plan: 'business', interval: 'year' })
    expect(lastFlow()).toEqual({
      type: 'subscription_update_confirm',
      subscriptionId: 'sub_1',
      itemId: 'si_1',
      priceId: PRICES.business.year,
    })
    // The price they already pay: nothing to confirm, so the plan picker opens.
    await portal({ intent: 'change_plan', plan: 'team', interval: 'month' })
    expect(lastFlow()).toEqual({ type: 'subscription_update', subscriptionId: 'sub_1' })

    await portal({ intent: 'payment_method' })
    expect(lastFlow()).toEqual({ type: 'payment_method_update' })

    await portal({ intent: 'cancel' })
    expect(lastFlow()).toEqual({ type: 'subscription_cancel', subscriptionId: 'sub_1' })

    // Already ending: the portal home is where the customer can resume it.
    await subscribe(AUTHLESS_ORG_ID, { cancelAt: new Date(Date.now() + 86_400_000) })
    await portal({ intent: 'cancel' })
    expect(lastFlow()).toBeNull()
    expect(gateway.portalCalls.at(-1)?.returnUrl).toContain('/settings/billing?portal=returned')
  })

  it('restores a paused connection as soon as the customer makes room', async () => {
    const app = await createApp()
    const { first, second } = await downgradeWithTwoConnections(app)
    expect(await suspendedIdsOf('connection')).toEqual([second.id])

    const removed = await app.request(`/api/connections/${first.id}`, { method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect(await suspendedIdsOf('connection')).toEqual([])
    const listed = await json(await app.request('/api/connections'))
    expect(listed.connections).toMatchObject([{ id: second.id, suspended: false }])
  })

  it('drops the pause on a resource the customer disables, and re-enabling needs room', async () => {
    const app = await createApp()
    const { first, second } = await downgradeWithTwoConnections(app)
    const patch = (id: string, enabled: boolean) =>
      app.request(`/api/connections/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      })

    // Disabling the paused connection clears its pause instead of leaving a stale one.
    expect((await patch(second.id, false)).status).toBe(200)
    expect(await suspendedIdsOf('connection')).toEqual([])
    // The plan's one connection is in use, so it cannot come back yet.
    expect((await patch(second.id, true)).status).toBe(409)
    expect((await patch(first.id, false)).status).toBe(200)
    const enabled = await patch(second.id, true)
    expect(enabled.status).toBe(200)
    expect((await json(enabled)).connection).toMatchObject({ enabled: true, suspended: false })
  })

  it('pauses alert rules with their connection and lets them be cleaned up', async () => {
    const app = await createApp()
    await subscribe(AUTHLESS_ORG_ID)
    const first = (await json(await createConnection(app, 'first'))).connection
    const second = (await json(await createConnection(app, 'second'))).connection
    const db = await getDb()
    const rule = (connectionId: string, name: string) => ({
      organizationId: AUTHLESS_ORG_ID,
      connectionId,
      name,
      type: 'job_failed' as const,
      config: {},
    })
    await db
      .insert(alertRule)
      .values([rule(first.id, 'f1'), rule(second.id, 's1'), rule(second.id, 's2')])

    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    invalidateEntitlementCache()

    // Three rules fit Free's allowance of three, but two watch a paused
    // connection: they are paused with it and stop using the allowance.
    expect(await suspendedIdsOf('connection')).toEqual([second.id])
    expect(await suspendedIdsOf('alert_rule')).toHaveLength(2)
    const usage = await billingRepository.getUsage(AUTHLESS_ORG_ID)
    expect(usage['alerts.enabled']).toBe(1)
    // Spare rule allowance cannot bring these back while their connection is
    // paused, and the connection has no room, so the sweep skips this org.
    expect(await billingRepository.listOrganizationsWithRestorableSuspensions()).toEqual([])

    // The paused connection still lists its rules (flagged) and lets them go.
    const queues = await app.request(`/api/c/${second.id}/queues`)
    expect(queues.status).toBe(403)
    expect((await json(queues)).code).toBe('connection_suspended')
    const listed = await json(await app.request(`/api/c/${second.id}/alerts/rules`))
    expect(listed.rules).toHaveLength(2)
    expect(listed.rules.every((r: { suspended: boolean }) => r.suspended)).toBe(true)
    const active = await json(await app.request(`/api/c/${first.id}/alerts/rules`))
    expect(active.rules).toMatchObject([{ name: 'f1', suspended: false }])

    const blocked = await app.request(`/api/connections/${second.id}`, { method: 'DELETE' })
    expect(blocked.status).toBe(409)
    expect((await json(blocked)).code).toBe('connection_has_alert_rules')
    for (const paused of listed.rules) {
      const deleted = await app.request(`/api/c/${second.id}/alerts/rules/${paused.id}`, {
        method: 'DELETE',
      })
      expect(deleted.status).toBe(202)
    }
    // Deleting clears the pauses too; nothing stale is left behind.
    expect(await suspendedIdsOf('alert_rule')).toEqual([])
  })

  it('lets rules on a paused connection be turned off but not changed otherwise', async () => {
    const app = await createApp()
    const { second } = await downgradeWithTwoConnections(app)
    const db = await getDb()
    const [paused] = await db
      .insert(alertRule)
      .values({
        organizationId: AUTHLESS_ORG_ID,
        connectionId: second.id,
        name: 'on-paused',
        type: 'job_failed' as const,
        config: {},
      })
      .returning()
    const patch = (body: unknown) =>
      app.request(`/api/c/${second.id}/alerts/rules/${paused!.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await patch({ name: 'renamed' })).status).toBe(403)
    expect((await patch({ enabled: false, name: 'renamed' })).status).toBe(403)
    expect((await patch({ enabled: false })).status).toBe(200)
  })

  it('never pauses anything while only restoring', async () => {
    const app = await createApp()
    const { second } = await downgradeWithTwoConnections(app)
    const db = await getDb()
    // A rule that predates rule-follows-connection pausing: still running.
    await db.insert(alertRule).values({
      organizationId: AUTHLESS_ORG_ID,
      connectionId: second.id,
      name: 'legacy',
      type: 'job_failed' as const,
      config: {},
    })
    expect(await suspendedIdsOf('connection')).toEqual([second.id])
    expect(await rebalanceCapacity(AUTHLESS_ORG_ID)).toBe(0)
    expect(await suspendedIdsOf('alert_rule')).toEqual([])
  })

  it('does not offer or accept rules on a paused connection in the allocation', async () => {
    const app = await createApp()
    const { first, second } = await downgradeWithTwoConnections(app)
    const db = await getDb()
    const [onPaused] = await db
      .insert(alertRule)
      .values([
        {
          organizationId: AUTHLESS_ORG_ID,
          connectionId: second.id,
          name: 'on-paused',
          type: 'job_failed' as const,
          config: {},
        },
        {
          organizationId: AUTHLESS_ORG_ID,
          connectionId: first.id,
          name: 'on-active',
          type: 'job_failed' as const,
          config: {},
        },
      ])
      .returning()
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    invalidateEntitlementCache()

    const overview = await json(await app.request('/api/billing'))
    const offered = overview.allocation['alerts.enabled'].map((o: { name: string }) => o.name)
    expect(offered).toEqual(['on-active'])

    const saved = await app.request('/api/billing/allocation', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep: { 'alerts.enabled': [onPaused!.id] } }),
    })
    expect(saved.status).toBe(400)
    expect((await json(saved)).code).toBe('allocation_rule_connection_paused')
  })

  it('leaves rules on a connection the customer disabled out of plan pauses', async () => {
    const app = await createApp()
    await subscribe(AUTHLESS_ORG_ID)
    const first = (await json(await createConnection(app, 'first'))).connection
    const second = (await json(await createConnection(app, 'second'))).connection
    const db = await getDb()
    await db.insert(alertRule).values({
      organizationId: AUTHLESS_ORG_ID,
      connectionId: first.id,
      name: 'on-first',
      type: 'job_failed' as const,
      config: {},
    })
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    invalidateEntitlementCache()
    expect(await suspendedIdsOf('connection')).toEqual([second.id])

    // Disabling the active connection makes room for the paused one. Its rule
    // is off because the connection is, not because of the plan.
    const disabled = await app.request(`/api/connections/${first.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(disabled.status).toBe(200)
    expect(await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).toEqual([])
    const entitlement = await json(await app.request('/api/billing/entitlement'))
    expect(entitlement.suspended).toEqual([])
  })

  it('restores a paused resource only while its limit still has room', async () => {
    const app = await createApp()
    const { second } = await downgradeWithTwoConnections(app)
    const item = {
      kind: 'connection' as const,
      resourceId: second.id,
      limit: 'connections.enabled',
    }
    // A decision made on stale state (or racing a create) cannot overfill the plan.
    expect(
      await billingRepository.restoreWithinLimits(AUTHLESS_ORG_ID, [{ ...item, allowed: 1 }])
    ).toEqual([])
    expect(await suspendedIdsOf('connection')).toEqual([second.id])
    expect(
      await billingRepository.restoreWithinLimits(AUTHLESS_ORG_ID, [{ ...item, allowed: 2 }])
    ).toEqual([{ kind: 'connection', resourceId: second.id }])
    expect(await suspendedIdsOf('connection')).toEqual([])
  })

  it('keeps a rule paused when its connection could not be restored', async () => {
    const app = await createApp()
    await subscribe(AUTHLESS_ORG_ID)
    await createConnection(app, 'first')
    const second = (await json(await createConnection(app, 'second'))).connection
    const db = await getDb()
    const [onSecond] = await db
      .insert(alertRule)
      .values({
        organizationId: AUTHLESS_ORG_ID,
        connectionId: second.id,
        name: 'on-second',
        type: 'job_failed' as const,
        config: {},
      })
      .returning()
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    expect(await suspendedIdsOf('alert_rule')).toEqual([onSecond!.id])

    // A create took the connection slot first: the connection stays paused,
    // and its rule must not be restored on its own.
    const restored = await billingRepository.restoreWithinLimits(AUTHLESS_ORG_ID, [
      { kind: 'connection', resourceId: second.id, limit: 'connections.enabled', allowed: 1 },
      { kind: 'alert_rule', resourceId: onSecond!.id, limit: 'alerts.enabled', allowed: 3 },
    ])
    expect(restored).toEqual([])
    expect(await suspendedIdsOf('connection')).toEqual([second.id])
    expect(await suspendedIdsOf('alert_rule')).toEqual([onSecond!.id])
  })

  it('never restores a paused rule above active ones when a connection is disabled', async () => {
    const app = await createApp()
    await subscribe(AUTHLESS_ORG_ID)
    const active = (await json(await createConnection(app, 'active'))).connection
    const other = (await json(await createConnection(app, 'other'))).connection
    const db = await getDb()
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000)
    const rule = (connectionId: string, name: string, minutesAgo: number) => ({
      organizationId: AUTHLESS_ORG_ID,
      connectionId,
      name,
      type: 'job_failed' as const,
      config: {},
      createdAt: at(minutesAgo),
    })
    const [oldest] = await db
      .insert(alertRule)
      .values([
        rule(active.id, 'oldest', 40),
        rule(other.id, 'on-other-1', 30),
        rule(other.id, 'on-other-2', 20),
        rule(active.id, 'newest', 10),
      ])
      .returning()
    // Team covers both connections and all four rules; Free allows one and three.
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    // The owner kept the newer rules and paused the oldest one.
    await billingRepository.unsuspend(AUTHLESS_ORG_ID)
    await billingRepository.suspend(
      AUTHLESS_ORG_ID,
      [{ kind: 'alert_rule', resourceId: oldest!.id }],
      'test'
    )
    await db.update(redisConnection).set({ enabled: false }).where(eq(redisConnection.id, other.id))
    invalidateEntitlementCache()

    // Rules on the disabled connection still count, so there is no room.
    await rebalanceCapacity(AUTHLESS_ORG_ID)
    expect(await suspendedIdsOf('alert_rule')).toEqual([oldest!.id])
    expect((await billingRepository.getUsage(AUTHLESS_ORG_ID))['alerts.enabled']).toBe(3)
  })

  it('lets rules follow connections chosen in the same allocation', async () => {
    const app = await createApp()
    await subscribe(AUTHLESS_ORG_ID)
    const first = (await json(await createConnection(app, 'first'))).connection
    const second = (await json(await createConnection(app, 'second'))).connection
    const db = await getDb()
    const rule = (connectionId: string, name: string) => ({
      organizationId: AUTHLESS_ORG_ID,
      connectionId,
      name,
      type: 'job_failed' as const,
      config: {},
    })
    const [onFirst, onSecond] = await db
      .insert(alertRule)
      .values([rule(first.id, 'on-first'), rule(second.id, 'on-second')])
      .returning()
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    await materializeEntitlement(AUTHLESS_ORG_ID, {
      reason: 'test',
      now: new Date(Date.now() + 8 * 86_400_000),
    })
    invalidateEntitlementCache()
    expect(await suspendedIdsOf('alert_rule')).toEqual([onSecond!.id])

    const allocate = (keep: Record<string, string[]>) =>
      app.request('/api/billing/allocation', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keep }),
      })

    // Swapping which connection stays: its rule may be chosen in the same request.
    const swapped = await allocate({
      'connections.enabled': [second.id],
      'alerts.enabled': [onSecond!.id],
    })
    expect(swapped.status).toBe(200)
    expect(await suspendedIdsOf('connection')).toEqual([first.id])
    expect(await suspendedIdsOf('alert_rule')).toEqual([onFirst!.id])

    // Choosing only connections still moves the rules with them.
    expect((await allocate({ 'connections.enabled': [first.id] })).status).toBe(200)
    expect(await suspendedIdsOf('connection')).toEqual([second.id])
    expect(await suspendedIdsOf('alert_rule')).toEqual([onSecond!.id])

    // A rule whose connection this allocation leaves paused is refused, unchanged.
    const refused = await allocate({ 'alerts.enabled': [onSecond!.id] })
    expect(refused.status).toBe(400)
    expect((await json(refused)).code).toBe('allocation_rule_connection_paused')
    expect(await suspendedIdsOf('alert_rule')).toEqual([onSecond!.id])
  })

  it('sweeps only organizations where a paused resource can come back', async () => {
    const app = await createApp()
    const { first, second } = await downgradeWithTwoConnections(app)
    expect(await billingRepository.listOrganizationsWithRestorableSuspensions()).toEqual([])

    // A pause left behind for a resource that no longer exists is pruned.
    await billingRepository.suspend(
      AUTHLESS_ORG_ID,
      [{ kind: 'service_account', resourceId: 'gone' }],
      'test'
    )
    expect(await billingRepository.pruneStaleSuspensions()).toBe(1)
    expect(await suspendedIdsOf('connection')).toEqual([second.id])

    // Room freed without an API call (the route would rebalance itself).
    const db = await getDb()
    await db.update(redisConnection).set({ enabled: false }).where(eq(redisConnection.id, first.id))
    expect(await billingRepository.listOrganizationsWithRestorableSuspensions()).toEqual([
      AUTHLESS_ORG_ID,
    ])
    await runEntitlementSweep()
    expect(await suspendedIdsOf('connection')).toEqual([])
  })

  it('applies only the limits the owner chose and keeps the window for the rest', async () => {
    const app = await createApp()
    await subscribe(AUTHLESS_ORG_ID)
    const first = (await json(await createConnection(app, 'first'))).connection
    const second = (await json(await createConnection(app, 'second'))).connection
    const db = await getDb()
    await db.insert(user).values({
      id: 'teammate',
      name: 'Teammate',
      email: 'teammate@example.com',
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    await db.insert(member).values({
      id: 'teammate-member',
      organizationId: AUTHLESS_ORG_ID,
      userId: 'teammate',
      role: 'member',
      createdAt: new Date(Date.now() + 1000),
    })
    // Downgrade now: connections and members are over Free, inside the window.
    await subscribe(AUTHLESS_ORG_ID, { status: 'canceled', endedAt: new Date() })
    expect(await billingRepository.listSuspensions(AUTHLESS_ORG_ID)).toEqual([])

    const saved = await app.request('/api/billing/allocation', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep: { 'connections.enabled': [second.id] } }),
    })
    expect(saved.status).toBe(200)
    expect(await suspendedIdsOf('connection')).toEqual([first.id])
    // The teammate's seat was not part of the choice and keeps its window.
    expect(await suspendedIdsOf('member')).toEqual([])
    const overview = await json(await app.request('/api/billing'))
    expect(overview.capacityAdjustmentExpiresAt).not.toBeNull()
  })
})
