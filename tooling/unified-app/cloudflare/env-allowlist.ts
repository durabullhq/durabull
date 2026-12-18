/**
 * Explicit allowlist of runtime environment variables forwarded from Cloudflare Worker
 * vars/secrets into the Bun container. Keeps container configuration declarative and
 * prevents leaking Cloudflare bindings or internal runtime objects.
 */
export const CONTAINER_ENV_KEYS = [
  'NODE_ENV',
  'PORT',
  'APP_BASE_URL',
  'BETTER_AUTH_URL',
  'BETTER_AUTH_SECRET',
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'REDIS_URL',
  'RESEND_API_KEY',
  'EMAIL_FROM',
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'GITHUB_OAUTH_CLIENT_ID',
  'GITHUB_OAUTH_CLIENT_SECRET',
  'DISABLE_RATE_LIMIT',
  'TRUST_PROXY',
  'VITE_PUBLIC_APP_URL',
  'POSTHOG_KEY',
  'POSTHOG_HOST',
  'DURABULL_CLOUD',
  'DURABULL_WEB_RUNTIME',
  'DURABULL_MARKETING_HOSTS',
  'DURABULL_REQUIRE_DATABASE',
  'DURABULL_BACKGROUND_ENABLED',
  'DURABULL_REDIS_URL_ENCRYPTION_KEY',
  'DURABULL_SECRET_ENCRYPTION_KEY',
  'DURABULL_TELEMETRY_HMAC_SECRET',
  'DURABULL_TELEMETRY_COLLECT_SECRET',
  'DURABULL_TELEMETRY_POSTHOG_HOST',
  'DURABULL_TELEMETRY_POSTHOG_KEY',
  'DURABULL_ALERT_ENABLED',
  'DURABULL_ALERT_POLL_INTERVAL_MS',
  'DURABULL_ALERT_JOB_RESOLVE_INTERVAL_MS',
  'DURABULL_REDIS_HEALTH_HISTORY_ENABLED',
  'DURABULL_REDIS_HEALTH_RETENTION_DAYS',
  'DURABULL_WEBHOOK_ALLOW_HTTP',
  'DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING',
  'DEMO_HEALTH_MAX_AGE_HOURS',
  'LINEAR_OAUTH_CLIENT_ID',
  'LINEAR_OAUTH_CLIENT_SECRET',
  'LINEAR_OAUTH_REDIRECT_URI',
  'LINEAR_OAUTH_ACTOR',
  'SLACK_CLIENT_ID',
  'SLACK_CLIENT_SECRET',
  'SLACK_SIGNING_SECRET',
  'SLACK_APP_ID',
  'SLACK_OAUTH_REDIRECT_URI',
  'DURABULL_BILLING_ENABLED',
  'DURABULL_BILLING_PURCHASES_ENABLED',
  'DURABULL_BILLING_TRIALS_ENABLED',
  'STRIPE_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'STRIPE_PORTAL_CONFIGURATION_ID',
  'STRIPE_PAYMENT_METHOD_CONFIGURATION_ID',
  'STRIPE_PRICE_TEAM_MONTHLY',
  'STRIPE_PRICE_TEAM_ANNUAL',
  'STRIPE_PRICE_BUSINESS_MONTHLY',
  'STRIPE_PRICE_BUSINESS_ANNUAL',
  'STRIPE_ENTERPRISE_PRODUCT_IDS',
  'DURABULL_STRIPE_LEGACY_PRICES',
] as const

export type ContainerEnvKey = (typeof CONTAINER_ENV_KEYS)[number]

export function collectContainerEnv(
  source: Record<string, unknown>
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of CONTAINER_ENV_KEYS) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) {
      result[key] = value
    }
  }
  // Ensure the container always enforces external PostgreSQL and trusts Cloudflare proxy headers.
  result.DURABULL_REQUIRE_DATABASE ??= '1'
  result.TRUST_PROXY ??= 'true'
  return result
}

export function shouldKeepContainerAwake(env: Record<string, unknown>): boolean {
  if (isContainerFenced(env)) return false
  const raw = env.DURABULL_BACKGROUND_ENABLED
  if (typeof raw !== 'string') return true
  const normalized = raw.trim().toLowerCase()
  return !['false', '0', 'no', 'n', 'off'].includes(normalized)
}

export function isContainerFenced(env: Record<string, unknown>): boolean {
  const raw = env.DURABULL_CONTAINER_FENCED
  if (typeof raw !== 'string') return false
  return ['true', '1', 'yes', 'y', 'on'].includes(raw.trim().toLowerCase())
}

/**
 * Resolve build-time marketing public URLs for a Cloudflare deployment target so
 * standby/Beta builds link to beta.durabull.io / app-beta.durabull.io while
 * `--env production` builds link to durabull.io / app.durabull.io.
 */
export function resolveDeployPublicEnv(
  args: readonly string[],
  currentEnv: Record<string, string | undefined> = {}
): { target: 'production' | 'beta'; env: Record<string, string> } {
  let envName = ''
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--env' || arg === '-e') {
      envName = (args[i + 1] ?? '').trim()
      break
    }
    if (arg?.startsWith('--env=')) {
      envName = arg.slice('--env='.length).trim()
      break
    }
  }
  const target: 'production' | 'beta' = envName === 'production' ? 'production' : 'beta'
  const defaults =
    target === 'production'
      ? {
          NEXT_PUBLIC_SITE_URL: 'https://durabull.io',
          NEXT_PUBLIC_WEB_APP_URL: 'https://app.durabull.io',
        }
      : {
          NEXT_PUBLIC_SITE_URL: 'https://beta.durabull.io',
          NEXT_PUBLIC_WEB_APP_URL: 'https://app-beta.durabull.io',
        }
  const resolved = {
    NEXT_PUBLIC_SITE_URL: currentEnv.NEXT_PUBLIC_SITE_URL?.trim() || defaults.NEXT_PUBLIC_SITE_URL,
    NEXT_PUBLIC_WEB_APP_URL:
      currentEnv.NEXT_PUBLIC_WEB_APP_URL?.trim() || defaults.NEXT_PUBLIC_WEB_APP_URL,
  }
  if (target === 'beta') {
    const siteHost = new URL(resolved.NEXT_PUBLIC_SITE_URL).hostname.toLowerCase()
    const appHost = new URL(resolved.NEXT_PUBLIC_WEB_APP_URL).hostname.toLowerCase()
    if (siteHost === 'durabull.io' || siteHost === 'www.durabull.io' || appHost === 'app.durabull.io') {
      throw new Error(
        `Refusing to build Beta deployment with production URLs (NEXT_PUBLIC_SITE_URL=${resolved.NEXT_PUBLIC_SITE_URL}, NEXT_PUBLIC_WEB_APP_URL=${resolved.NEXT_PUBLIC_WEB_APP_URL}). Unset production NEXT_PUBLIC_* vars or pass --env production.`
      )
    }
  }
  return { target, env: resolved }
}

/**
 * Strip internal @cloudflare/containers routing headers at Worker ingress so
 * untrusted callers cannot redirect requests away from defaultPort (3000).
 */
export function sanitizeForwardRequest(request: Request): Request {
  if (!request.headers.has('cf-container-target-port')) {
    return request
  }
  const headers = new Headers(request.headers)
  headers.delete('cf-container-target-port')
  return new Request(request, { headers })
}
