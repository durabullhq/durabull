import {
  and,
  authSchema,
  eq,
  getDb,
  MEMBER_ROLE_NAMES,
  type NewOauthAccessToken,
  oauthAccessToken,
  oauthApplication,
  oauthConsent,
  organizationSchema,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import {
  getCanonicalMcpResourceUri,
  MCP_ALL_SCOPES,
  MCP_OAUTH_SCOPES_SUPPORTED,
  normalizeResourceUri,
} from '@durabull/mcp/auth'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { mcp, organization } from 'better-auth/plugins'
import { MCP_OAUTH_CONSENT_PATH } from './mcp-consent'
import { organizationAccess } from './organization-access'

const isProduction = env.NODE_ENV === 'production'

/**
 * Check if an error is the expected stale session error.
 * This occurs when setSessionCookie is called with a null session,
 * typically during organization switching with expired/stale sessions.
 */
function isStaleSessionError(error: unknown): boolean {
  return error instanceof TypeError && String(error).includes('session.session.token')
}

/**
 * Custom logger configuration to filter out expected errors in development.
 * In production, all errors are logged for observability.
 */
const customLogger = {
  level: 'error' as const,
  log: (level: string, message: string, ...args: unknown[]) => {
    // Filter out stale session errors in development
    if (!isProduction) {
      const messageStr = String(message)
      const argsStr = args.map(String).join(' ')
      const fullMessage = `${messageStr} ${argsStr}`

      if (fullMessage.includes('session.session.token')) {
        return // Suppress this expected error in development
      }
    }

    // Log errors normally
    console.log(`[Better Auth] ${level}:`, message, ...args)
  },
}

/**
 * Custom error handler to suppress expected errors in development.
 * In production, errors are logged for observability.
 */
const onAPIError = {
  onError: (error: unknown) => {
    // Suppress stale session errors in development
    if (!isProduction && isStaleSessionError(error)) {
      return // Don't log in development
    }

    // Log all errors in production, or unexpected errors in development
    console.error('[Better Auth] API Error:', error)
  },
}

/** One role, as opposed to several joined by commas or a name with spaces around it. */
const ROLE_NAME = /^[\w-]+$/

/**
 * Better Auth checks "may this caller grant owner?" by comparing each submitted
 * role as a whole, then stores the text, which is later split on commas and
 * trimmed. So "admin,owner" or "owner " passes its check and an admin becomes an
 * owner. Several roles must be sent as a list, one name per item, which it does
 * check correctly. Better Auth would also store a role nobody defined, and
 * "viewer" next to another role would say two opposite things, so both are refused.
 */
const rejectAmbiguousRoles = createAuthMiddleware(async (ctx) => {
  if (!ctx.path.startsWith('/organization/')) return
  const role: unknown = ctx.body?.role
  if (role === undefined) return
  const names: unknown[] = Array.isArray(role) ? role : [role]
  const known: readonly unknown[] = MEMBER_ROLE_NAMES
  if (!names.length || !names.every((name) => known.includes(name))) {
    throw new APIError('BAD_REQUEST', {
      message: 'Send each role as a single known name, or several roles as a list.',
      code: 'invalid_role',
    })
  }
  if (names.length > 1 && names.includes('viewer')) {
    throw new APIError('BAD_REQUEST', {
      message: 'The viewer role cannot be combined with another role.',
      code: 'invalid_role',
    })
  }
})

/**
 * Invitations stored before roles were checked may still say "admin,owner", and
 * accepting one copies that text into the membership. Once stored it looks the
 * same as an allowed list, so an invitation may only carry one role.
 */
function assertSingleInvitationRole(role: string) {
  if (ROLE_NAME.test(role)) return
  throw new APIError('BAD_REQUEST', {
    message:
      'This invitation holds more than one role, so it can no longer be used. Ask an organization owner or admin to cancel it and send a new one.',
    code: 'invalid_invitation_role',
  })
}

/** Resending keeps the stored role, whatever the request says, and runs no invitation hook. */
const rejectAmbiguousInvitations = createAuthMiddleware(async (ctx) => {
  if (ctx.path !== '/organization/invite-member') return
  const { role, resend, email } = ctx.body ?? {}
  if (Array.isArray(role)) assertSingleInvitationRole(role.join(','))
  if (!resend || typeof email !== 'string') return
  const session = await getSessionFromCtx(ctx)
  if (!session) return
  const organizationId = ctx.body.organizationId ?? session.session.activeOrganizationId
  if (typeof organizationId !== 'string') return
  const { invitation, member } = organizationSchema
  const db = await getDb()
  // Joined to the caller's membership, so outsiders learn nothing about invitations.
  const pending = await db
    .select({ role: invitation.role })
    .from(invitation)
    .innerJoin(
      member,
      and(eq(member.organizationId, invitation.organizationId), eq(member.userId, session.user.id))
    )
    .where(
      and(
        eq(invitation.organizationId, organizationId),
        eq(invitation.email, email.toLowerCase()),
        eq(invitation.status, 'pending')
      )
    )
  for (const stored of pending) assertSingleInvitationRole(stored.role ?? '')
})

const beforeAuthRequest = createAuthMiddleware(async (ctx) => {
  await rejectAmbiguousRoles(ctx)
  await rejectAmbiguousInvitations(ctx)
})

/**
 * Data passed to the sendInvitationEmail callback by better-auth's organization plugin.
 * This matches the type expected by the plugin.
 */
export interface InvitationEmailData {
  id: string
  email: string
  role: string
  organization: {
    id: string
    name: string
    slug: string
    createdAt: Date
    logo?: string | null
    metadata?: unknown
  }
  invitation: {
    id: string
    organizationId: string
    email: string
    role: string
    status: string
    expiresAt: Date
    inviterId: string
    teamId?: string | null
  }
  inviter: {
    id: string
    userId: string
    organizationId: string
    role: string
    createdAt: Date
    user: {
      id: string
      name: string
      email: string
      image?: string | null
    }
  }
}

/**
 * Options for creating the auth instance.
 */
export interface CreateAuthOptions {
  /** Base URL for the auth server (e.g., http://localhost:3001) */
  baseURL?: string
  /** Trusted origins for CORS */
  trustedOrigins?: string[]
  /** Callback to send invitation emails when a user is invited to an organization */
  sendInvitationEmail?: (data: InvitationEmailData, request?: Request) => Promise<void>
  /**
   * Deployment policy hooks for organization membership. Durabull Cloud uses
   * them to enforce plan seat reservations and billing ownership at the auth
   * plugin boundary, because invitations bypass the custom team routes.
   * Hooks reject by throwing a Better Auth APIError.
   */
  organizationPolicy?: OrganizationPolicyHooks
  /** An account was created, whichever way somebody signed up. Must not throw or take long. */
  onUserCreated?: (user: { id: string; authMethod: string | null }) => void
}

export interface OrganizationPolicyHooks {
  beforeCreateInvitation?: (input: {
    organizationId: string
    email: string
    role: string
  }) => Promise<void>
  beforeUpdateMemberRole?: (input: {
    organizationId: string
    previousRole: string
    role: string
  }) => Promise<void>
  beforeAcceptInvitation?: (input: {
    organizationId: string
    invitationId: string
    userId: string
  }) => Promise<void>
  beforeDeleteOrganization?: (input: { organizationId: string; userId: string }) => Promise<void>
  /**
   * A member was removed or a pending invitation was cancelled or rejected, so
   * a seat reservation was released. Must not throw: the change already happened.
   */
  afterSeatFreed?: (input: { organizationId: string }) => Promise<void>
  /** Return true when the user may not create another organization (abuse control). */
  hasReachedOrganizationLimit?: (user: { id: string }) => Promise<boolean>
}

/** `email`, or the provider somebody came back from. */
function signUpMethod(
  context: { path?: string; params?: Record<string, string> } | null
): string | null {
  if (context?.path?.startsWith('/sign-up/email')) return 'email'
  return context?.path?.startsWith('/callback/') ? (context.params?.id ?? null) : null
}

/**
 * Create and configure the Better Auth instance
 * Supports:
 * - Email/Password authentication
 * - Google OAuth
 * - GitHub OAuth
 * - Organization management
 */
export async function createAuth(options?: CreateAuthOptions) {
  const db = await getDb()

  return betterAuth({
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: user,
        session: authSchema.authSession,
        account: authSchema.authAccount,
        verification: authSchema.authVerification,
        organization: organizationSchema.organization,
        member: organizationSchema.member,
        invitation: organizationSchema.invitation,
        oauthApplication,
        oauthAccessToken,
        oauthConsent,
      },
    }),
    logger: customLogger,
    onAPIError,
    hooks: { before: beforeAuthRequest },
    baseURL: options?.baseURL,
    trustedOrigins: options?.trustedOrigins ?? [env.APP_BASE_URL],
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false, // Set to true in production with email service
    },
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ['google', 'github'],
        allowDifferentEmails: true, // Allow linking accounts with different emails
      },
    },
    socialProviders: {
      google: {
        clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? '',
        clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET ?? '',
        disableImplicitSignUp: true, // Prevents auto-creating new users, requires explicit sign-up or linking
      },
      github: {
        clientId: env.GITHUB_OAUTH_CLIENT_ID ?? '',
        clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET ?? '',
        disableImplicitSignUp: true, // Prevents auto-creating new users, requires explicit sign-up or linking
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // Update session every 24 hours
      cookieCache: {
        enabled: true,
        maxAge: 60 * 5, // 5 minutes
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (created, context) => {
            options?.onUserCreated?.({ id: created.id, authMethod: signUpMethod(context) })
          },
        },
      },
      session: {
        create: {
          after: async (session) => {
            try {
              await db
                .update(user)
                .set({ lastSignInAt: new Date() })
                .where(eq(user.id, session.userId))
            } catch (error) {
              console.error('[Better Auth] Failed to update last_sign_in_at:', error)
            }
          },
        },
      },
      oauthAccessToken: {
        create: {
          before: async (token: NewOauthAccessToken) => {
            const canonicalResource = getCanonicalMcpResourceUri(
              options?.baseURL ?? env.APP_BASE_URL
            )
            const normalizedResource = normalizeResourceUri(token.resource ?? canonicalResource)
            return {
              data: {
                ...token,
                resource: normalizedResource,
              },
            }
          },
          after: async (token: { id: string; resource: string | null }) => {
            const canonicalResource = normalizeResourceUri(
              getCanonicalMcpResourceUri(options?.baseURL ?? env.APP_BASE_URL)
            )

            // Better Auth may occasionally persist null `resource` on MCP tokens; patch only that case.
            if (typeof token.resource === 'string' && token.resource.trim().length > 0) {
              return
            }

            try {
              await db
                .update(oauthAccessToken)
                .set({ resource: canonicalResource, updatedAt: new Date() })
                .where(eq(oauthAccessToken.id, token.id))
            } catch (error) {
              console.error('[Better Auth] Failed to set MCP resource on access token:', error)
            }
          },
        },
      },
    },
    plugins: [
      organization({
        ...organizationAccess,
        allowUserToCreateOrganization: true,
        // Seat and invitation capacity is enforced by the deployment policy
        // (database triggers plus organizationPolicy hooks), not by the
        // plugin's fixed defaults of 100.
        membershipLimit: 100_000,
        invitationLimit: 100_000,
        ...(options?.organizationPolicy?.hasReachedOrganizationLimit && {
          organizationLimit: options.organizationPolicy.hasReachedOrganizationLimit,
        }),
        ...(options?.sendInvitationEmail && {
          sendInvitationEmail: options.sendInvitationEmail,
        }),
        organizationHooks: {
          beforeCreateInvitation: async ({ invitation }) => {
            await options?.organizationPolicy?.beforeCreateInvitation?.({
              organizationId: invitation.organizationId,
              email: invitation.email,
              role: invitation.role,
            })
          },
          beforeUpdateMemberRole: async ({ member, newRole, organization }) => {
            await options?.organizationPolicy?.beforeUpdateMemberRole?.({
              organizationId: organization.id,
              previousRole: member.role,
              role: newRole,
            })
          },
          beforeAcceptInvitation: async ({ invitation, user }) => {
            assertSingleInvitationRole(invitation.role)
            await options?.organizationPolicy?.beforeAcceptInvitation?.({
              organizationId: invitation.organizationId,
              invitationId: invitation.id,
              userId: user.id,
            })
          },
          beforeDeleteOrganization: async ({ organization, user }) => {
            await options?.organizationPolicy?.beforeDeleteOrganization?.({
              organizationId: organization.id,
              userId: user.id,
            })
          },
          afterRemoveMember: async ({ organization }) => {
            await options?.organizationPolicy?.afterSeatFreed?.({ organizationId: organization.id })
          },
          afterCancelInvitation: async ({ organization }) => {
            await options?.organizationPolicy?.afterSeatFreed?.({ organizationId: organization.id })
          },
          afterRejectInvitation: async ({ organization }) => {
            await options?.organizationPolicy?.afterSeatFreed?.({ organizationId: organization.id })
          },
        },
      }),
      mcp({
        loginPage: '/login',
        resource: getCanonicalMcpResourceUri(options?.baseURL ?? env.APP_BASE_URL),
        oidcConfig: {
          loginPage: '/login',
          consentPage: MCP_OAUTH_CONSENT_PATH,
          scopes: [...MCP_ALL_SCOPES],
          metadata: {
            scopes_supported: [...MCP_OAUTH_SCOPES_SUPPORTED],
          },
        },
      }),
    ],
  })
}

export type Auth = Awaited<ReturnType<typeof createAuth>>

// Re-export types from better-auth for convenience
export type { Session, User } from 'better-auth/types'
