import { randomUUID } from 'node:crypto'
import { AnalyticsEvents } from '@durabull/analytics/events'
import { captureUserServerEvent } from '@durabull/analytics/server'
import {
  type BillingInterval,
  LIVE_SUBSCRIPTION_STATUSES,
  type PurchasablePlanCode,
  type SubscriptionStatus,
} from '@durabull/billing'
import { billingRepository } from '@durabull/dal'
import { recordBillingEvent } from './analytics'
import { getBillingConfig, TRIAL_PERIOD_DAYS } from './config'
import { getBillingGateway, type PortalFlow } from './gateway'
import { reconcileOrganization } from './reconcile'

const CHECKOUT_TTL_MS = 30 * 60 * 1000
/** Abuse control: one person can start trials for at most this many organizations. */
export const MAX_TRIALS_PER_USER = 2

export type CheckoutRefusal =
  | 'purchases_paused'
  | 'price_unavailable'
  | 'subscription_exists'
  | 'trials_unavailable'
  | 'trial_not_eligible'
  | 'email_unverified'
  | 'no_billing_account'

export class CheckoutRefusedError extends Error {
  constructor(
    readonly reason: CheckoutRefusal,
    message: string
  ) {
    super(message)
    this.name = 'CheckoutRefusedError'
  }
}

export interface StartCheckoutInput {
  organizationId: string
  organizationName: string
  organizationSlug: string
  user: { id: string; email: string; emailVerified: boolean }
  planCode: PurchasablePlanCode
  interval: BillingInterval
  trial: boolean
}

function billingPageUrl(slug: string, query: string): string {
  return `${getBillingConfig().appBaseUrl}/${encodeURIComponent(slug)}/settings/billing?${query}`
}

async function isTrialUnused(organizationId: string, userId: string): Promise<boolean> {
  // One after the other: the first usually settles it, and the last looks beyond this organization.
  const account = await billingRepository.findAccount(organizationId)
  if (account?.trialConsumedAt) return false
  if ((await billingRepository.listSubscriptions(organizationId)).length > 0) return false
  return (await billingRepository.countTrialsStartedByUser(userId)) < MAX_TRIALS_PER_USER
}

/** Whether Checkout would accept a trial now, so that nobody is offered one it then refuses. */
export async function canStartTrial(
  organizationId: string,
  user: { id: string; emailVerified: boolean }
): Promise<boolean> {
  const config = getBillingConfig()
  if (!config.trialsEnabled || !config.purchasesEnabled || !user.emailVerified) return false
  return isTrialUnused(organizationId, user.id)
}

/**
 * Create (or reuse) the organization's single hosted Checkout attempt. The
 * browser return never grants access; only reconciled Stripe state does.
 */
export async function startCheckout(
  input: StartCheckoutInput
): Promise<{ url: string; reused: boolean }> {
  const config = getBillingConfig()
  if (!config.purchasesEnabled) {
    throw new CheckoutRefusedError(
      'purchases_paused',
      'New purchases are temporarily paused. Please try again later.'
    )
  }
  const priceId = config.purchasePrices[input.planCode]?.[input.interval]
  if (!priceId) {
    throw new CheckoutRefusedError('price_unavailable', 'That plan is not available for purchase.')
  }

  // Converge with Stripe first when we already have a customer, so an
  // uncertain local record never leads to a second subscription.
  const existingAccount = await billingRepository.findAccount(input.organizationId)
  if (existingAccount) {
    await reconcileOrganization(input.organizationId, { reason: 'checkout_preflight' })
  }

  return billingRepository.withOrganizationLock(input.organizationId, async () => {
    const current = await billingRepository.findCurrentSubscription(input.organizationId)
    if (current && LIVE_SUBSCRIPTION_STATUSES.has(current.status as SubscriptionStatus)) {
      throw new CheckoutRefusedError(
        'subscription_exists',
        'This organization already has a subscription. Use Manage billing to change plans.'
      )
    }

    let account = existingAccount ?? (await billingRepository.findAccount(input.organizationId))

    let trialDays: number | null = null
    if (input.trial) {
      if (!config.trialsEnabled) {
        throw new CheckoutRefusedError('trials_unavailable', 'Trials are not available right now.')
      }
      if (input.planCode !== 'business') {
        throw new CheckoutRefusedError(
          'trial_not_eligible',
          'The free trial is for the Business plan.'
        )
      }
      if (!input.user.emailVerified) {
        throw new CheckoutRefusedError(
          'email_unverified',
          'Verify your email address before starting a trial.'
        )
      }
      if (!(await isTrialUnused(input.organizationId, input.user.id))) {
        throw new CheckoutRefusedError(
          'trial_not_eligible',
          'This organization is not eligible for another trial. You can subscribe directly.'
        )
      }
      trialDays = TRIAL_PERIOD_DAYS
    }

    const open = await billingRepository.findOpenCheckoutAttempt(input.organizationId)
    if (open) {
      const reusable =
        open.expiresAt.getTime() > Date.now() + 60_000 &&
        open.stripePriceId === priceId &&
        open.trial === (trialDays !== null) &&
        open.url
      if (reusable && open.url) return { url: open.url, reused: true }
      if ((await closeOpenAttempt(open)) === 'completed') {
        // The previous session completed while this request was starting a
        // new one; its subscription arrives through reconciliation.
        throw new CheckoutRefusedError(
          'subscription_exists',
          'A purchase for this organization just completed. Refresh to see your plan.'
        )
      }
    }

    const gateway = getBillingGateway()
    if (!account) {
      const customer = await gateway.createCustomer({
        organizationId: input.organizationId,
        organizationName: input.organizationName,
        email: input.user.email,
        // Stable key: retries and concurrent owners reuse one Customer.
        idempotencyKey: `durabull-customer-${input.organizationId}`,
      })
      account = await billingRepository.bindAccount({
        organizationId: input.organizationId,
        stripeCustomerId: customer.id,
        livemode: customer.livemode,
        billingContactUserId: input.user.id,
      })
    }

    const expiresAt = new Date(Date.now() + CHECKOUT_TTL_MS)
    const idempotencyKey = randomUUID()
    const attempt = await billingRepository.createCheckoutAttempt({
      organizationId: input.organizationId,
      createdByUserId: input.user.id,
      planCode: input.planCode,
      billingInterval: input.interval,
      stripePriceId: priceId,
      trial: trialDays !== null,
      idempotencyKey,
      expiresAt,
    })
    if (!attempt) {
      throw new CheckoutRefusedError(
        'subscription_exists',
        'Another purchase for this organization is already in progress.'
      )
    }

    try {
      const session = await gateway.createCheckoutSession({
        customerId: account.stripeCustomerId,
        priceId,
        organizationId: input.organizationId,
        attemptId: attempt.id,
        trialDays,
        successUrl: billingPageUrl(
          input.organizationSlug,
          'checkout=success&session_id={CHECKOUT_SESSION_ID}'
        ),
        cancelUrl: billingPageUrl(input.organizationSlug, 'checkout=canceled'),
        expiresAt,
        idempotencyKey,
      })
      await billingRepository.attachCheckoutSession(attempt.id, session.id, session.url)
      if (!session.url) throw new Error('Stripe did not return a Checkout URL.')
      recordBillingEvent('checkout_started', input.organizationId, {
        plan: input.planCode,
        billing_interval: input.interval,
        trial: trialDays !== null,
      })
      return { url: session.url, reused: false }
    } catch (error) {
      await billingRepository.setCheckoutAttemptStatus({ id: attempt.id }, 'failed')
      throw error
    }
  })
}

function recordPurchase(attempt: CheckoutAttempt): void {
  const properties = {
    plan: attempt.planCode,
    billing_interval: attempt.billingInterval,
    trial: attempt.trial,
  }
  recordBillingEvent('checkout_completed', attempt.organizationId, properties)
  if (!attempt.createdByUserId) return
  void captureUserServerEvent({
    event: AnalyticsEvents.USER_CHECKOUT_COMPLETED,
    userId: attempt.createdByUserId,
    properties,
  }).catch((error) => console.warn('[billing] Could not record a checkout:', String(error)))
}

/**
 * Targeted refresh after the customer returns from Checkout. The session must
 * belong to this organization; access still comes only from reconciliation.
 */
export async function confirmCheckoutReturn(
  organizationId: string,
  sessionId: string
): Promise<{ status: 'complete' | 'open' | 'expired' | 'unknown' }> {
  const attempt = await billingRepository.findCheckoutAttemptBySession(sessionId)
  if (!attempt || attempt.organizationId !== organizationId) return { status: 'unknown' }
  const session = await getBillingGateway().retrieveCheckoutSession(sessionId)
  if (!session || session.organizationId !== organizationId) return { status: 'unknown' }
  if (session.status === 'expired') {
    await billingRepository.setCheckoutAttemptStatus({ id: attempt.id }, 'expired')
    return { status: 'expired' }
  }
  if (session.status === 'complete') {
    await reconcileOrganization(organizationId, { reason: 'checkout_return' })
    recordPurchase(attempt)
  }
  return { status: session.status }
}

type CheckoutAttempt = NonNullable<
  Awaited<ReturnType<typeof billingRepository.findOpenCheckoutAttempt>>
>

/**
 * Close an open attempt. Expiring first closes the race with a customer who is
 * completing the session right now: afterwards the session is either expired
 * (and can no longer complete) or already complete. Call with the
 * organization lock held.
 */
async function closeOpenAttempt(open: CheckoutAttempt): Promise<'closed' | 'completed'> {
  if (open.stripeSessionId) {
    const gateway = getBillingGateway()
    await gateway.expireCheckoutSession(open.stripeSessionId)
    const session = await gateway.retrieveCheckoutSession(open.stripeSessionId)
    if (session?.status === 'complete') {
      await billingRepository.setCheckoutAttemptStatus({ id: open.id }, 'completed')
      return 'completed'
    }
  }
  await billingRepository.setCheckoutAttemptStatus({ id: open.id }, 'expired')
  return 'closed'
}

/**
 * The customer came back from Checkout without paying. Close the attempt so
 * the page stops waiting for a confirmation that will never arrive.
 */
export async function cancelCheckoutAttempt(
  organizationId: string
): Promise<{ status: 'canceled' | 'complete' | 'none' }> {
  const result = await billingRepository.withOrganizationLock(organizationId, async () => {
    const open = await billingRepository.findOpenCheckoutAttempt(organizationId)
    if (!open) return { status: 'none' as const }
    return (await closeOpenAttempt(open)) === 'completed'
      ? { status: 'complete' as const, paid: open }
      : { status: 'canceled' as const }
  })
  if (result.status === 'complete') {
    await reconcileOrganization(organizationId, { reason: 'checkout_return' })
    recordPurchase(result.paid)
  }
  return { status: result.status }
}

/** What the owner wants to do in the Customer Portal; decides where the session opens. */
export type PortalIntent =
  | { intent: 'manage' }
  | { intent: 'payment_method' }
  | { intent: 'cancel' }
  | { intent: 'change_plan'; plan?: PurchasablePlanCode; interval?: BillingInterval }

/** Statuses the Customer Portal can change or cancel. */
const PORTAL_EDITABLE_STATUSES: ReadonlySet<string> = new Set(['active', 'trialing', 'past_due'])

async function resolvePortalFlow(
  organizationId: string,
  request: PortalIntent
): Promise<PortalFlow | null> {
  if (request.intent === 'manage') return null
  if (request.intent === 'payment_method') return { type: 'payment_method_update' }

  const subscription = await billingRepository.findCurrentSubscription(organizationId)
  if (
    !subscription ||
    !PORTAL_EDITABLE_STATUSES.has(subscription.status) ||
    // Invoiced contracts are changed with their agreement, not self-serve.
    subscription.collectionMethod === 'send_invoice'
  ) {
    return null
  }
  const subscriptionId = subscription.stripeSubscriptionId

  if (request.intent === 'cancel') {
    const alreadyEnding = subscription.cancelAtPeriodEnd || subscription.cancelAt !== null
    return alreadyEnding ? null : { type: 'subscription_cancel', subscriptionId }
  }

  const priceId =
    request.plan && request.interval
      ? getBillingConfig().purchasePrices[request.plan]?.[request.interval]
      : undefined
  if (priceId && priceId !== subscription.stripePriceId && subscription.stripeSubscriptionItemId) {
    // Straight to Stripe's confirmation of this exact change, with proration shown.
    return {
      type: 'subscription_update_confirm',
      subscriptionId,
      itemId: subscription.stripeSubscriptionItemId,
      priceId,
    }
  }
  return { type: 'subscription_update', subscriptionId }
}

/**
 * Short-lived hosted Customer Portal session for this organization, opened on
 * the screen that matches what the owner asked for where Stripe supports it.
 */
export async function createPortalSession(
  organizationId: string,
  organizationSlug: string,
  request: PortalIntent = { intent: 'manage' }
): Promise<{ url: string }> {
  const account = await billingRepository.findAccount(organizationId)
  if (!account) {
    throw new CheckoutRefusedError(
      'no_billing_account',
      'This organization has no billing account yet.'
    )
  }
  return getBillingGateway().createPortalSession({
    customerId: account.stripeCustomerId,
    returnUrl: billingPageUrl(organizationSlug, 'portal=returned'),
    flow: await resolvePortalFlow(organizationId, request),
  })
}

/** Most recent invoices shown on the billing page. */
export const INVOICE_LIST_LIMIT = 12

/**
 * The organization's recent invoices, read from Stripe when the owner opens
 * the billing page. Hosted invoice links expire, so they are never stored.
 */
export async function listInvoices(organizationId: string) {
  const account = await billingRepository.findAccount(organizationId)
  if (!account) return []
  return getBillingGateway().listInvoices(account.stripeCustomerId, INVOICE_LIST_LIMIT)
}

/** Expire abandoned attempts so a new purchase can start. */
export async function expireStaleCheckoutAttempts(now = new Date()): Promise<number> {
  const stale = await billingRepository.listExpiredCheckoutAttempts(now)
  for (const attempt of stale) {
    if (attempt.stripeSessionId) {
      const session = await getBillingGateway().retrieveCheckoutSession(attempt.stripeSessionId)
      if (session?.status === 'complete') {
        await reconcileOrganization(attempt.organizationId, { reason: 'checkout_sweep' })
        continue
      }
      if (session?.status === 'open') await getBillingGateway().expireCheckoutSession(session.id)
    }
    await billingRepository.setCheckoutAttemptStatus({ id: attempt.id }, 'expired')
  }
  return stale.length
}
