import { isAllowedPosthogHostname } from '@durabull/analytics/server'
import { getDatabaseMode, shouldUseEnvConnections } from '@durabull/dal'
import { isEmailConfigured } from '@durabull/email'
import { env } from '@durabull/env'
import { isConnectorRedisUrl } from '@durabull/utils/connector-url'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
import { secureHeaders } from 'hono/secure-headers'

import { authActivityRecorder } from './activity/auth-activity'
import { activityRecorder } from './activity/middleware'
import { assertBillingDeploymentSafe, getBillingConfig } from './billing/config'
import { toBillingHttpError } from './billing/errors'
import {
  isConnectorEnabled,
  isConnectorEnabledFor,
  isConnectorLimitedToOrganizations,
} from './connector'
import { LOST_REPLY, StreamAbortError } from './connector/resp-scanner'
import type { DemoVisit } from './demo/accounts'
import { IDLE_LIMIT_MS, readDemoConfig } from './demo/config'
import { isDemoRequest } from './demo/visitor'
import { getAuth } from './lib/auth'
import { isAuthlessMode } from './lib/authless'
import { getAppVersionPayload } from './lib/build-info'
import { bootstrapServerAnalytics } from './lib/configure-server-analytics'
import { touchUserLastSignIn } from './lib/last-sign-in'
import { getOutboundAddresses } from './lib/outbound-addresses'
import { RedisUnavailableError } from './lib/redis'
import { isWeeklyEmailEnabled } from './lib/weekly-email'
import { mountMcpWellKnownRoutes } from './mcp/auth/mount-well-known'
import { mountMcpIngress } from './mcp/mount'
import { createMcpOAuthAnalyticsMiddleware } from './mcp/observability/mcp-oauth-analytics'
import { createMcpRequestAnalyticsMiddleware } from './mcp/observability/mcp-request-analytics'
import { createSessionMiddleware } from './middleware/auth'
import { suspendedMemberAuthGuard } from './middleware/billing-auth-guard'
import { createConnectionMiddleware } from './middleware/connection'
import {
  apiRateLimiter,
  authRateLimiter,
  mcpOAuthRegisterRateLimiter,
  mcpRateLimiter,
  telemetryCollectRateLimiter,
} from './middleware/rate-limit'
import { readOnlyRoleGuard } from './middleware/read-only-guard'
import { uncachedOrganizationSession } from './middleware/uncached-session'
import activityRoutes from './routes/activity'
import alertDestinationsRoutes from './routes/alert-destinations'
import alertWebhookDestinationsRoutes from './routes/alert-webhook-destinations'
import alertsRoutes from './routes/alerts'
import alertsGlobalRoutes from './routes/alerts-global'
import authRoutes from './routes/auth'
import billingRoutes, { billingWebhookRoutes } from './routes/billing'
import connectionsRoutes from './routes/connections'
import connectorsRoutes from './routes/connectors'
import emailPreferencesRoutes from './routes/email-preferences'
import invitationsRoutes from './routes/invitations'
import jobsRoutes from './routes/jobs'
import mcpOAuthRoutes from './routes/mcp-oauth'
import metricsRoutes from './routes/metrics'
import queuesRoutes from './routes/queues'
import redisKeysRoutes from './routes/redis-keys'
import scheduledJobsRoutes from './routes/scheduled-jobs'
import serviceAccountsRoutes from './routes/service-accounts'
import slackEventsRoutes from './routes/slack-events'
import slackIntegrationRoutes from './routes/slack-integration'
import teamRoutes from './routes/team'
import telemetryRoutes, { getTelemetryStatus } from './routes/telemetry'
import userSettingsRoutes from './routes/user-settings'
import workersRoutes from './routes/workers'

bootstrapServerAnalytics()

const DEFAULT_POSTHOG_API_HOST = 'https://us.i.posthog.com'
const DEFAULT_POSTHOG_UI_HOST = 'https://us.posthog.com'
const NO_STORE_CACHE_CONTROL = 'no-store, no-cache, must-revalidate, max-age=0'
const REDIS_CONNECTION_ERROR_MESSAGE =
  'Unable to connect to Redis for this connection. Verify Redis URL, credentials, TLS settings, and IP allowlist, then retry.'

function getPosthogApiHost(): string {
  const rawHost = env.POSTHOG_HOST?.trim()
  if (!rawHost) return DEFAULT_POSTHOG_API_HOST

  const hostWithProtocol = /^https?:\/\//i.test(rawHost) ? rawHost : `https://${rawHost}`

  try {
    const parsedHost = new URL(hostWithProtocol)
    let appBaseUrl: URL | null = null
    if (env.APP_BASE_URL) {
      try {
        appBaseUrl = new URL(env.APP_BASE_URL)
      } catch {
        appBaseUrl = null
      }
    }
    const pointsToAppHost = appBaseUrl ? parsedHost.host === appBaseUrl.host : false
    const pointsToProxyPath =
      parsedHost.pathname === '/ingest' || parsedHost.pathname.startsWith('/ingest/')

    if (pointsToAppHost || pointsToProxyPath) {
      console.warn(
        `[PostHog] POSTHOG_HOST "${rawHost}" points to this app/proxy. Falling back to ${DEFAULT_POSTHOG_API_HOST}`
      )
      return DEFAULT_POSTHOG_API_HOST
    }

    if (parsedHost.protocol !== 'https:' || !isAllowedPosthogHostname(parsedHost.hostname)) {
      console.warn(
        `[PostHog] POSTHOG_HOST "${rawHost}" is not an allowed PostHog host. Falling back to ${DEFAULT_POSTHOG_API_HOST}`
      )
      return DEFAULT_POSTHOG_API_HOST
    }

    return `${parsedHost.origin}${parsedHost.pathname.replace(/\/$/, '')}`
  } catch {
    console.warn(
      `[PostHog] Invalid POSTHOG_HOST "${rawHost}", falling back to ${DEFAULT_POSTHOG_API_HOST}`
    )
    return DEFAULT_POSTHOG_API_HOST
  }
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

function redactSensitiveErrorData(message: string): string {
  return message
    .replace(/(redis(?:s)?:\/\/)([^@/\s]+)@/gi, '$1[REDACTED]@')
    .replace(/(args:\s*\[[^\]]*?"[^"]*?",\s*")[^"]*(")/gi, '$1[REDACTED]$2')
}

/**
 * What ioredis says for every command that has no reply when its connection ends. Answers for direct
 * connections stay as they were before there were connectors.
 */
function isClosedPrivateConnection(error: unknown, connectionUrl: string | undefined): boolean {
  return (
    error instanceof Error &&
    error.message === 'Connection is closed.' &&
    connectionUrl !== undefined &&
    isConnectorRedisUrl(connectionUrl)
  )
}

/** Redis may have run the command, so whoever sent a write has to look before sending it again. */
function noReplyMessage(error: Error, method: string): string {
  const reason = error instanceof StreamAbortError ? error.message : LOST_REPLY
  if (method !== 'GET' && method !== 'HEAD') {
    return `${reason} The change may have been made; check before you repeat it.`
  }
  return reason === LOST_REPLY ? `${reason} Try again.` : reason
}

function isRedisConnectionError(error: unknown): boolean {
  if (error instanceof RedisUnavailableError) {
    return true
  }

  const message = normalizeErrorMessage(error).toLowerCase()
  if (message.includes('failed to decrypt redis connection url')) {
    return false
  }

  return [
    'failed to connect to redis',
    'unable to connect to redis',
    'redis connection failed recently',
    'client ip address is not in the allowlist',
    'invalid username-password pair',
    'authentication failed',
    'wrongpass',
    'noauth',
    'econnrefused',
    'enotfound',
    'etimedout',
  ].some((indicator) => message.includes(indicator))
}

/**
 * Options for creating the API app
 */
export interface CreateApiAppOptions {
  /**
   * Whether to enable request logging (default: true)
   */
  enableLogging?: boolean
  /**
   * CORS origins to allow (default: common dev/prod origins)
   */
  corsOrigins?: string[]
  /**
   * Refuse unsafe Cloud billing deployments at startup (default: true).
   * Only route tests that exercise billing in authless mode disable it.
   */
  enforceBillingDeploymentSafety?: boolean
}

function getAppConfig(organizationId?: string | null) {
  const persistence = getDatabaseMode()
  const posthogKey = env.POSTHOG_KEY ?? null

  return {
    authless: isAuthlessMode(),
    envConnections: shouldUseEnvConnections(),
    persistence,
    stateless: persistence === 'pglite',
    environment: env.NODE_ENV ?? 'development',
    posthog: {
      enabled: !!posthogKey,
      key: posthogKey,
      host: '/ingest',
      uiHost: DEFAULT_POSTHOG_UI_HOST,
    },
    telemetry: getTelemetryStatus(),
    ...(isConnectorEnabled()
      ? {
          connectors: isConnectorEnabledFor(organizationId),
          /** `connectors` is not the same for every organization. */
          connectorsByOrganization: isConnectorLimitedToOrganizations(),
        }
      : {}),
    version: getAppVersionPayload(),
    billing: {
      enabled: getBillingConfig().enabled,
    },
    weeklyEmail: { enabled: isWeeklyEmailEnabled() },
    // Whether alert emails can be sent, so the app does not offer one that never arrives.
    email: { enabled: isEmailConfigured() },
    outboundAddresses: getOutboundAddresses(),
  }
}

type AppConfig = ReturnType<typeof getAppConfig>

/**
 * What the page gets on the demo hostname: nothing a visitor could not use, and no telemetry about
 * customers. Statistics go to the project of the public site, as an event of the visitor
 * (docs/demo-analytics.md), and through the app, because the demo hostname has no way to PostHog.
 */
function withoutOutsideServices(config: AppConfig, visit: DemoVisit | undefined) {
  return {
    ...config,
    demo: {
      endsAt: visit?.endsAt ?? null,
      idleMinutes: IDLE_LIMIT_MS / 60_000,
      appUrl: env.APP_BASE_URL,
    },
    posthog: { ...config.posthog, host: new URL('/ingest', env.APP_BASE_URL).toString() },
    telemetry: { ...config.telemetry, enabled: false },
    connectors: false,
    connectorsByOrganization: false,
    billing: { enabled: false },
    weeklyEmail: { enabled: false },
    // Alerts are simulated, and the page should offer them like it does to customers.
    email: { enabled: true },
    outboundAddresses: [],
  }
}

function getAppMode() {
  const config = getAppConfig()
  return {
    authless: config.authless,
    envConnections: config.envConnections,
    persistence: config.persistence,
  }
}

/**
 * Define the API routes structure for type inference
 * This chains all routes to preserve types for Hono RPC
 */
const apiRoutes = new Hono()
  // Auth routes - Better Auth handles all /auth/* requests (no session middleware needed)
  .route('/auth', authRoutes)
  // Public invitations route - allows fetching invite details without auth
  .route('/invitations', invitationsRoutes)
  // Health check (no auth needed)
  .get('/health', (c) => c.json({ status: 'ok', timestamp: Date.now() }))
  .get('/app/version', (c) => {
    c.header('Cache-Control', NO_STORE_CACHE_CONTROL)
    return c.json(
      getAppVersionPayload({
        version: c.req.query('clientVersion'),
        buildId: c.req.query('clientBuildId'),
      })
    )
  })
  // App bootstrap config for the web client
  .get('/app/config', (c) => c.json(getAppConfig()))
  // Backward-compatible app mode subset
  .get('/mode', (c) => c.json(getAppMode()))
  .route('/telemetry', telemetryRoutes)
  // Session endpoint - middleware applied at runtime, types inferred here
  .get('/session', (c) => {
    const user = c.get('user')
    const session = c.get('session')
    const organization = c.get('organization')
    return c.json({ user, session, organization })
  })
  // Connections endpoint
  .route('/connections', connectionsRoutes)
  .route('/connectors', connectorsRoutes)
  .route('/team', teamRoutes)
  .route('/billing/webhook', billingWebhookRoutes)
  .route('/billing', billingRoutes)
  .route('/slack', slackEventsRoutes)
  .route('/integrations/slack', slackIntegrationRoutes)
  .route('/service-accounts', serviceAccountsRoutes)
  .route('/activity', activityRoutes)
  // User settings
  .route('/user-settings', userSettingsRoutes)
  .route('/alerts/destinations', alertDestinationsRoutes)
  // Deprecated alias for the webhook-only destination API.
  .route('/alerts/webhook-destinations', alertWebhookDestinationsRoutes)
  .route('/alerts', alertsGlobalRoutes)
  // Connected routes under /c/:connectionId
  .route('/c/:connectionId/alerts', alertsRoutes)
  .route('/c/:connectionId/queues', queuesRoutes)
  .route('/c/:connectionId/queues', jobsRoutes)
  .route('/c/:connectionId/scheduled-jobs', scheduledJobsRoutes)
  .route('/c/:connectionId/metrics', metricsRoutes)
  .route('/c/:connectionId/workers', workersRoutes)
  .route('/c/:connectionId/redis-keys', redisKeysRoutes)

/**
 * Type export for Hono RPC client usage.
 * Use this type with hc() to get type-safe API calls:
 *
 * ```ts
 * import { hc } from 'hono/client'
 * import type { ApiType } from '@durabull/api-server/app'
 *
 * const client = hc<ApiType>('/api')
 * ```
 */
export type ApiType = typeof apiRoutes

/**
 * Creates and configures the Hono API app with all routes and middleware.
 * This function does NOT start a server - it only returns the configured app.
 *
 * Use this to:
 * - Run standalone with Bun.serve (see index.ts)
 * - Mount as middleware in another server (e.g., TanStack Start)
 * - Test API routes
 *
 * @returns Object containing the Hono app and API router
 */
// Default CORS origins based on environment
const getDefaultCorsOrigins = () => {
  return [env.APP_BASE_URL ?? 'http://localhost:5173']
}

export async function createApiApp(options: CreateApiAppOptions = {}) {
  const {
    enableLogging = true,
    corsOrigins = getDefaultCorsOrigins(),
    enforceBillingDeploymentSafety = true,
  } = options

  const app = new Hono()

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return error.getResponse()
    }

    // Entitlement denials and capacity-trigger rejections share one shape
    // across every route, so handlers can simply let them propagate.
    const billingError = toBillingHttpError(error)
    if (billingError) {
      return c.json(billingError.body, billingError.status)
    }

    const lostReply =
      error instanceof StreamAbortError ||
      isClosedPrivateConnection(error, c.get('connectionUrl' as never) as string | undefined)
    if (lostReply || isRedisConnectionError(error)) {
      const detail = redactSensitiveErrorData(normalizeErrorMessage(error))
      if (lostReply) {
        // The route and not the path, which has names of queues and ids of jobs. "Connection is closed."
        // can also be a client that Durabull closed too early, and only the stack tells that apart.
        const where = `${c.req.method} ${routePath(c, -1)} (${c.get('connectionId' as never)})`
        const stack = !(error instanceof StreamAbortError) && error.stack
        console.error(`[redis] ${where}: ${stack ? redactSensitiveErrorData(stack) : detail}`)
      } else if (!(error instanceof RedisUnavailableError)) {
        // The Redis client reports an unreachable Redis itself, once instead of with every request.
        console.error(`[redis] ${detail}`)
      }
      return c.json(
        {
          error: 'Redis connection unavailable',
          ...(error instanceof RedisUnavailableError && error.problem
            ? {
                code: error.problem,
                message: error.publicMessage ?? REDIS_CONNECTION_ERROR_MESSAGE,
              }
            : lostReply
              ? {
                  ...(error instanceof StreamAbortError && error.overLimit
                    ? { code: 'connector_limit' }
                    : {}),
                  message: noReplyMessage(error, c.req.method),
                }
              : { message: REDIS_CONNECTION_ERROR_MESSAGE }),
          detail: env.NODE_ENV === 'production' ? undefined : detail,
        },
        503
      )
    }

    console.error('[api] Unhandled error:', error)
    return c.json(
      {
        error: 'Internal server error',
        message: 'An unexpected error occurred while processing this request.',
      },
      500
    )
  })

  // Middleware (path-only request logging so OAuth codes/state query strings never hit logs)
  if (enableLogging) {
    app.use('*', async (c, next) => {
      if (c.req.path === '/api/health') {
        await next()
        return
      }

      const start = performance.now()
      await next()
      const durationMs = Math.round(performance.now() - start)
      console.log(`${c.req.method} ${c.req.path} ${c.res.status} ${durationMs}ms`)
    })
  }

  // Security headers
  app.use(
    '*',
    secureHeaders({
      strictTransportSecurity: 'max-age=31536000; includeSubDomains',
      xContentTypeOptions: 'nosniff',
      xFrameOptions: 'DENY',
    })
  )

  // Before everything that looks at who is asking (docs/adr/0004).
  const demoConfig = readDemoConfig()
  if (demoConfig) {
    const { startDemo } = await import('./demo')
    const demo = await startDemo(demoConfig)
    app.use('*', demo.gate)
    app.route('/api/demo', demo.routes)
  }

  app.use(
    '/api/*',
    cors({
      origin: corsOrigins,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
      credentials: true, // Required for auth cookies
    })
  )

  // Rate limiting
  app.use('/api/auth/*', createMcpOAuthAnalyticsMiddleware())
  app.use('/api/auth/organization/*', uncachedOrganizationSession)

  // Skip rate limiting for session checks - these are read-only and shouldn't break user sessions
  // Only rate limit actual auth actions (sign-in, sign-up, etc.)
  app.use('/api/auth/*', async (c, next) => {
    const path = c.req.path
    // Don't rate limit session checks - they're read-only
    if (path.includes('/get-session') || path.includes('/session')) {
      return next()
    }
    if (path.includes('/mcp/register')) {
      return mcpOAuthRegisterRateLimiter(c, next)
    }
    return authRateLimiter(c, next)
  })

  // General rate limiting for non-auth API endpoints
  app.use('/api/*', async (c, next) => {
    // Skip auth routes (handled above) and signed Stripe and Slack deliveries,
    // which arrive in bursts from the providers' shared egress addresses.
    if (
      c.req.path.startsWith('/api/auth') ||
      c.req.path === '/api/billing/webhook' ||
      c.req.path.startsWith('/api/slack/')
    ) {
      return next()
    }
    return apiRateLimiter(c, next)
  })

  // Body size limit to prevent payload-based attacks (1MB max)
  app.use(
    '/api/*',
    bodyLimit({
      maxSize: 1024 * 1024, // 1MB
      onError: (c) =>
        c.json({ error: 'Payload Too Large', message: 'Request body exceeds 1MB limit' }, 413),
    })
  )

  // After the body limit, because both read the body. The guard is inside the recorder, so what it
  // refuses is recorded as refused.
  app.use('/api/auth/organization/*', authActivityRecorder)
  app.use('/api/auth/organization/*', suspendedMemberAuthGuard)

  app.use('/api/telemetry/collect', telemetryCollectRateLimiter)
  app.use(
    '/api/telemetry/collect',
    bodyLimit({
      maxSize: 128 * 1024,
      onError: (c) =>
        c.json({ error: 'Payload Too Large', message: 'Telemetry batch exceeds 128KB' }, 413),
    })
  )

  // Cloud billing is a managed-deployment policy; refuse unsafe combinations
  // (such as billing with authless access) before serving any request.
  if (enforceBillingDeploymentSafety) assertBillingDeploymentSafe()

  // Initialize auth and create middleware
  const auth = isAuthlessMode() ? undefined : await getAuth()
  const sessionMiddleware = createSessionMiddleware(auth)
  const connectionMiddleware = createConnectionMiddleware(auth)

  // Create the runtime API with middleware applied
  const api = new Hono()
    // Public routes (no auth needed)
    .route('/auth', authRoutes)
    .route('/invitations', invitationsRoutes)
    .route('/email', emailPreferencesRoutes)
    .get('/health', (c) => c.json({ status: 'ok', timestamp: Date.now() }))
    .get('/app/version', (c) => {
      c.header('Cache-Control', NO_STORE_CACHE_CONTROL)
      return c.json(
        getAppVersionPayload({
          version: c.req.query('clientVersion'),
          buildId: c.req.query('clientBuildId'),
        })
      )
    })
    .get('/mode', (c) => c.json(getAppMode()))
    .route('/telemetry', telemetryRoutes)
    .route('/billing/webhook', billingWebhookRoutes)
    // Slack-signed requests (events, slash commands, interactions); no session.
    .route('/slack', slackEventsRoutes)

  // Around the session and role checks, so refused changes are recorded too.
  api.use('*', activityRecorder)

  // Apply session middleware to routes that need it
  api.use('/session', sessionMiddleware)
  api.use('/app/config', sessionMiddleware)
  api.use('/connections/*', sessionMiddleware)
  if (isConnectorEnabled()) api.use('/connectors/*', sessionMiddleware)
  api.use('/team/*', sessionMiddleware)
  api.use('/user-settings/*', sessionMiddleware)
  api.use('/mcp/*', sessionMiddleware)
  api.use('/alerts/*', sessionMiddleware)
  api.use('/billing/*', async (c, next) => {
    if (c.req.path.endsWith('/billing/webhook')) return next()
    return sessionMiddleware(c, next)
  })
  api.use('/service-accounts/*', sessionMiddleware)
  api.use('/integrations/*', sessionMiddleware)
  api.use('/activity/*', sessionMiddleware)
  // Connection middleware includes session handling - no need for both
  api.use('/c/:connectionId/*', connectionMiddleware)
  // Needs the session set above, and must stay before the routes it protects.
  api.use('*', readOnlyRoleGuard)

  // Mount routes with middleware applied
  api
    .get('/app/config', async (c) => {
      await touchUserLastSignIn(c.get('user')?.id)
      const config = getAppConfig(c.get('organizationId'))
      return c.json(isDemoRequest(c) ? withoutOutsideServices(config, c.get('demoVisit')) : config)
    })
    .get('/session', (c) => {
      const user = c.get('user')
      const session = c.get('session')
      const organization = c.get('organization')
      return c.json({ user, session, organization })
    })
    .route('/connections', connectionsRoutes)
    .route('/connectors', connectorsRoutes)
    .route('/team', teamRoutes)
    .route('/billing', billingRoutes)
    .route('/service-accounts', serviceAccountsRoutes)
    .route('/activity', activityRoutes)
    .route('/user-settings', userSettingsRoutes)
    .route('/mcp', mcpOAuthRoutes)
    .route('/alerts/destinations', alertDestinationsRoutes)
    .route('/alerts/webhook-destinations', alertWebhookDestinationsRoutes)
    .route('/alerts', alertsGlobalRoutes)
    .route('/integrations/slack', slackIntegrationRoutes)
    .route('/c/:connectionId/alerts', alertsRoutes)
    .route('/c/:connectionId/queues', queuesRoutes)
    .route('/c/:connectionId/queues', jobsRoutes)
    .route('/c/:connectionId/scheduled-jobs', scheduledJobsRoutes)
    .route('/c/:connectionId/metrics', metricsRoutes)
    .route('/c/:connectionId/workers', workersRoutes)
    .route('/c/:connectionId/redis-keys', redisKeysRoutes)

  // Mount API under /api prefix
  app.route('/api', api)

  // Public domain verification for the OpenAI plugin directory.
  app.get('/.well-known/openai-apps-challenge', (c) => {
    c.header('Cache-Control', NO_STORE_CACHE_CONTROL)
    return c.text('7BAVDPjAMMASK3UBJ4mApVuOpmUawUdFn_dJ42qwtlY')
  })

  const appBaseUrl = env.APP_BASE_URL ?? 'http://localhost:5173'

  app.use('/.well-known/oauth-protected-resource', createMcpOAuthAnalyticsMiddleware())
  app.use('/.well-known/oauth-authorization-server', createMcpOAuthAnalyticsMiddleware())

  // OAuth Protected Resource Metadata (RFC 9728) on app origin
  app.route('/', mountMcpWellKnownRoutes(appBaseUrl))

  // MCP Streamable HTTP ingress (before SPA/static fallbacks in index.ts)
  // Hono's wildcard also matches /mcp; register once to avoid double charging.
  app.use('/mcp/*', createMcpRequestAnalyticsMiddleware())
  app.use('/mcp/*', mcpRateLimiter)
  app.route('/mcp', await mountMcpIngress())

  // PostHog reverse proxy to bypass ad blockers
  // See: https://posthog.com/docs/advanced/proxy
  // Uses env.POSTHOG_HOST for the API host, defaults to US region.
  const posthogApiHost = getPosthogApiHost()
  const posthogAssetsHost = posthogApiHost.replace('.i.posthog.com', '-assets.i.posthog.com')

  // CORS for PostHog proxy - allows cross-origin requests from marketing/docs hosts
  const productionIngestOrigins = new Set([
    'https://durabull.io',
    'https://www.durabull.io',
    'https://app.durabull.io',
  ])
  if (env.APP_BASE_URL) {
    try {
      productionIngestOrigins.add(new URL(env.APP_BASE_URL).origin)
    } catch {
      // ignore invalid URL
    }
  }
  if (demoConfig) productionIngestOrigins.add(demoConfig.origin)
  const configuredMarketingHosts = process.env.DURABULL_MARKETING_HOSTS
  if (configuredMarketingHosts) {
    for (const rawHost of configuredMarketingHosts.split(',')) {
      const host = rawHost.trim().toLowerCase()
      if (host && host !== 'localhost' && !host.includes('://') && !host.includes('/')) {
        productionIngestOrigins.add(`https://${host}`)
      }
    }
  }

  app.use(
    '/ingest/*',
    cors({
      origin:
        env.NODE_ENV === 'production'
          ? [...productionIngestOrigins]
          : ['http://localhost:3002', 'http://localhost:5173', 'https://durabull.io'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type'],
    })
  )

  app.all('/ingest/*', async (c) => {
    const url = new URL(c.req.url)
    const pathname = url.pathname

    // Static assets (like the JS SDK) come from the assets host
    const isStaticAsset = pathname.startsWith('/ingest/static/')
    const targetHost = isStaticAsset ? posthogAssetsHost : posthogApiHost

    // Remove the /ingest prefix to get the actual PostHog path
    const posthogPath = pathname.replace(/^\/ingest/, '')
    const targetUrl = `${targetHost}${posthogPath}${url.search}`

    // Clone headers, removing host-specific ones
    const headers = new Headers(c.req.raw.headers)
    headers.delete('host')
    headers.delete('connection')
    // This path shares the app's origin, so browsers attach the session cookie.
    headers.delete('cookie')
    headers.delete('authorization')
    // PostHog is behind Cloudflare too, which refuses requests that carry its own headers.
    const clientIp = headers.get('cf-connecting-ip')
    if (clientIp) headers.set('x-forwarded-for', clientIp)
    for (const name of [...headers.keys()]) {
      if (name.startsWith('cf-') || name === 'cdn-loop') headers.delete(name)
    }
    headers.set('x-forwarded-host', url.host)

    try {
      const response = await fetch(targetUrl, {
        method: c.req.method,
        headers,
        body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
        duplex: 'half',
      } as RequestInit)

      // Clone response headers
      const responseHeaders = new Headers(response.headers)
      responseHeaders.delete('content-encoding')
      responseHeaders.delete('transfer-encoding')

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders,
      })
    } catch (error) {
      console.error(`PostHog proxy error: ${String(error)}`)
      return c.text('Proxy Error', 502)
    }
  })

  return { app, api }
}
