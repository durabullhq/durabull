import type { OrganizationPolicyHooks } from '@durabull/auth'
import { LIVE_SUBSCRIPTION_STATUSES, type SubscriptionStatus } from '@durabull/billing'
import { billingRepository, eq, getDb, hasMemberRole, isOwnerRole, member } from '@durabull/dal'
import { APIError } from 'better-auth/api'
import { isBillingEnabled, isCloudStandbyBillingGuardActive } from './config'
import { assertCapacity, rebalanceCapacity, requireFeature } from './entitlements'
import {
  BillingStateUnverifiedError,
  FeatureNotEntitledError,
  PlanLimitReachedError,
} from './errors'

/** Abuse control: a person can own at most this many organizations on Cloud. */
export const MAX_OWNED_ORGANIZATIONS_PER_USER = 10

function toApiError(error: unknown): never {
  if (error instanceof PlanLimitReachedError) {
    // Same 409 contract as the HTTP routes (ADR-0002).
    throw new APIError('CONFLICT', { ...error.toBody() })
  }
  if (error instanceof FeatureNotEntitledError) {
    throw new APIError('FORBIDDEN', { ...error.toBody() })
  }
  if (error instanceof BillingStateUnverifiedError) {
    throw new APIError('SERVICE_UNAVAILABLE', { ...error.toBody() })
  }
  throw error
}

/**
 * Giving someone the viewer role needs a plan with it. What a viewer may do is
 * never read from the plan (see `readOnlyRoleGuard`), so a downgrade leaves
 * existing viewers read-only.
 */
async function requireRoleOnPlan(organizationId: string, role: string): Promise<void> {
  if (hasMemberRole(role, 'viewer')) await requireFeature(organizationId, 'members.viewer_role')
}

/**
 * Better Auth organization-plugin hooks for Cloud billing. Invitations and
 * acceptances travel through the auth plugin, not the custom team routes, so
 * seat reservations are enforced here (with the database trigger as the
 * race-free backstop). A frontend limit around the Invite button alone would
 * not close the direct auth API path.
 */
export function createBillingOrganizationPolicy(): OrganizationPolicyHooks | undefined {
  const billingEnabled = isBillingEnabled()
  const standbyGuard = isCloudStandbyBillingGuardActive()
  if (!billingEnabled && !standbyGuard) return undefined

  const beforeDeleteOrganization: NonNullable<
    OrganizationPolicyHooks['beforeDeleteOrganization']
  > = async ({ organizationId, userId }) => {
    if (!billingEnabled) {
      // Cloud standby shares production PostgreSQL with billing writes disabled:
      // block organization deletions unconditionally so FK cascades cannot delete
      // stored entitlements, suspensions, or billing records.
      throw new APIError('BAD_REQUEST', {
        message:
          'Organizations cannot be deleted from a standby deployment. Delete the organization from the primary deployment.',
        code: 'billing_standby_read_only',
      })
    }
    // Deleting an organization with a live subscription would orphan it.
    // This protects billing integrity, so it applies in every rollout mode.
    const current = await billingRepository.findCurrentSubscription(organizationId)
    if (current && LIVE_SUBSCRIPTION_STATUSES.has(current.status as SubscriptionStatus)) {
      throw new APIError('BAD_REQUEST', {
        message:
          'Cancel this organization’s subscription in Settings → Billing and wait for it to end before deleting the organization.',
        code: 'billing_subscription_active',
      })
    }
    // Billing rows are removed with the organization; keep the Stripe
    // identifiers so later refunds or disputes can still be matched.
    const [account, subscriptions] = await Promise.all([
      billingRepository.findAccount(organizationId),
      billingRepository.listSubscriptions(organizationId),
    ])
    if (account || subscriptions.length > 0) {
      await billingRepository.recordOperatorAction({
        organizationId,
        action: 'organization_deleted',
        actor: userId,
        reason: 'Organization deleted by an owner',
        details: {
          stripeCustomerId: account?.stripeCustomerId ?? null,
          subscriptions: subscriptions.map((sub) => ({
            id: sub.stripeSubscriptionId,
            status: sub.status,
            planCode: sub.planCode,
          })),
        },
      })
    }
  }

  const hasReachedOrganizationLimit: NonNullable<
    OrganizationPolicyHooks['hasReachedOrganizationLimit']
  > = async (user) => {
    const db = await getDb()
    const rows = await db
      .select({ role: member.role })
      .from(member)
      .where(eq(member.userId, user.id))
    return rows.filter((row) => isOwnerRole(row.role)).length >= MAX_OWNED_ORGANIZATIONS_PER_USER
  }

  if (!billingEnabled) {
    // Cloud standby: preserve stored suspension checks, org-deletion protection,
    // and abuse caps without invoking entitlement materialization or capacity rebalances.
    return {
      async beforeAcceptInvitation({ invitationId }) {
        if (await billingRepository.isSuspended('invitation', invitationId)) {
          throw new APIError('FORBIDDEN', {
            message:
              'This invitation is paused because the organization is above its plan’s member limit. Ask the owner to restore it or upgrade.',
            code: 'invitation_suspended',
          })
        }
      },
      beforeDeleteOrganization,
      hasReachedOrganizationLimit,
    }
  }

  return {
    async beforeCreateInvitation({ organizationId, role }) {
      try {
        await requireRoleOnPlan(organizationId, role)
        await assertCapacity(organizationId, 'members.reserved', 1)
      } catch (error) {
        toApiError(error)
      }
    },

    async beforeUpdateMemberRole({ organizationId, previousRole, role }) {
      // Saving the role someone already has assigns nothing.
      if (role === previousRole) return
      try {
        await requireRoleOnPlan(organizationId, role)
      } catch (error) {
        toApiError(error)
      }
    },

    // Accepting is not checked for the viewer role: the invitation was made
    // while the plan had it, and refusing would only invite a wider role.
    async beforeAcceptInvitation({ organizationId, invitationId }) {
      if (await billingRepository.isSuspended('invitation', invitationId)) {
        throw new APIError('FORBIDDEN', {
          message:
            'This invitation is paused because the organization is above its plan’s member limit. Ask the owner to restore it or upgrade.',
          code: 'invitation_suspended',
        })
      }
      try {
        // Acceptance converts an existing reservation into a membership, so it
        // needs no additional capacity, only that the reservation still fits.
        await assertCapacity(organizationId, 'members.reserved', 0)
      } catch (error) {
        // The person accepting is not a member yet and cannot change the plan,
        // so they get who to ask rather than an upgrade prompt.
        if (error instanceof PlanLimitReachedError) {
          throw new APIError('CONFLICT', {
            message:
              'This organization has more people than its plan includes, so the invitation cannot be accepted yet. It stays valid: ask the organization owner to free a seat or upgrade, then try again.',
            code: 'invitation_seat_unavailable',
          })
        }
        toApiError(error)
      }
    },

    beforeDeleteOrganization,

    async afterSeatFreed({ organizationId }) {
      // The seat is already free; a paused member or invitation takes it.
      await rebalanceCapacity(organizationId)
    },

    hasReachedOrganizationLimit,
  }
}
