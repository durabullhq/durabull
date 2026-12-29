import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config as loadDotenv } from 'dotenv'
import { z } from 'zod'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const repoRoot = path.resolve(__dirname, '../../..')
const envPath = path.join(repoRoot, '.env')

let envLoaded = false

function loadEnvFile(): void {
  if (envLoaded) return
  // Cwd first: when running `bun tooling/scripts/...` from the repo root, this is the real `.env`.
  // Module-relative `repoRoot` can disagree with cwd in some workspace/symlink layouts.
  const cwdEnvPath = path.join(process.cwd(), '.env')
  loadDotenv({ path: cwdEnvPath, quiet: true })
  if (cwdEnvPath !== envPath) {
    loadDotenv({ path: envPath, quiet: true })
  }
  envLoaded = true
}

const emptyToUndefined = (value: unknown) => {
  if (typeof value === 'string' && value.trim() === '') return undefined
  return value
}

const optionalString = z.preprocess(emptyToUndefined, z.string().optional())
const optionalInt = z.preprocess(emptyToUndefined, z.coerce.number().int().optional())
const optionalNonNegativeInt = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().nonnegative().optional()
)
const optionalBoolean = z.preprocess((value) => {
  if (value === undefined) return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === '') return undefined
    if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true
    if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false
  }
  if (typeof value === 'number') return value === 1
  return value
}, z.boolean().optional())

/**
 * A boolean, or a comma-separated list of the organizations a feature is on for. Their ids have 32
 * characters ("authless-org" has 12), so a mistyped `true` or a word such as `none` is refused.
 */
const optionalSwitch = z.preprocess(
  (value) => {
    if (typeof value !== 'string') return value
    const flag = optionalBoolean.safeParse(value)
    if (flag.success) return flag.data
    return value
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  },
  z
    .custom<boolean | string[]>(
      (value) =>
        typeof value === 'boolean' ||
        (Array.isArray(value) &&
          value.length > 0 &&
          value.every((id) => /^[\w-]{12,64}$/.test(String(id)))),
      'must be true, false or a comma-separated list of organization ids'
    )
    .optional()
)

const nodeEnvSchema = z.preprocess(
  emptyToUndefined,
  z.enum(['development', 'test', 'production']).optional()
)

const appBaseUrlSchema = z.preprocess(
  emptyToUndefined,
  z.string().default('http://localhost:5173')
)
const emailFromSchema = z.preprocess(
  emptyToUndefined,
  z.string().default('Durabull <no-reply@durabull.io>')
)
const linearOauthActorSchema = z.preprocess(
  emptyToUndefined,
  z.enum(['user', 'app']).default('user')
)

const envSchema = z.object({
  NODE_ENV: nodeEnvSchema,
  APP_BASE_URL: appBaseUrlSchema,
  PORT: optionalInt,
  BETTER_AUTH_SECRET: optionalString,
  DATABASE_URL: optionalString,
  /**
   * Optional direct (non-pooled) Postgres URL used only for startup migrations
   * and their session lock. Set it when DATABASE_URL goes through a
   * transaction-mode pooler such as PgBouncer. Defaults to DATABASE_URL.
   */
  DATABASE_MIGRATION_URL: optionalString,
  REDIS_URL: optionalString,
  RESEND_API_KEY: optionalString,
  EMAIL_FROM: emailFromSchema,
  /** Send the weekly summary to owners and admins. Off unless set to true. */
  DURABULL_WEEKLY_EMAIL_ENABLED: optionalBoolean,
  /** Most summaries sent per week, so that the rest of the email quota is left to alerts. */
  DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK: optionalNonNegativeInt,
  /**
   * Days after the email about an unreachable connection until it is suspended. 0 turns both off.
   * Defaults to 7 with DURABULL_CLOUD, and to 0 without.
   */
  DURABULL_CONNECTION_SUSPEND_AFTER_DAYS: optionalNonNegativeInt,
  GOOGLE_OAUTH_CLIENT_ID: optionalString,
  GOOGLE_OAUTH_CLIENT_SECRET: optionalString,
  GITHUB_OAUTH_CLIENT_ID: optionalString,
  GITHUB_OAUTH_CLIENT_SECRET: optionalString,
  DISABLE_RATE_LIMIT: optionalBoolean,
  /** When true, honor X-Forwarded-For / X-Real-IP / CF-Connecting-IP for rate limiting. Auto-enabled on Durabull Cloud. */
  TRUST_PROXY: optionalBoolean,
  CI: optionalBoolean,
  ASSET_PRELOAD_MAX_SIZE: optionalNonNegativeInt,
  ASSET_PRELOAD_VERBOSE_LOGGING: optionalBoolean,
  VITE_PUBLIC_APP_URL: optionalString,
  POSTHOG_KEY: optionalString,
  POSTHOG_HOST: optionalString,
  DURABULL_TELEMETRY_HMAC_SECRET: optionalString,
  DURABULL_TELEMETRY_COLLECT_SECRET: optionalString,
  DURABULL_TELEMETRY_POSTHOG_HOST: optionalString,
  DURABULL_TELEMETRY_POSTHOG_KEY: optionalString,
  DURABULL_CLOUD: optionalBoolean,
  DURABULL_AUTHLESS: optionalBoolean,
  /** Dev-only MCP bearer when `DURABULL_AUTHLESS=true` (use a long random value locally). */
  MCP_AUTHLESS_BEARER_TOKEN: optionalString,
  DURABULL_ENV_CONNECTIONS: optionalBoolean,
  /** Addresses this deployment reaches Redis from, shown next to the connection URL field. */
  DURABULL_OUTBOUND_IPS: optionalString,
  /**
   * With DURABULL_CLOUD, connections to private, local and reserved addresses are refused. Set to
   * true to allow them, for example to test the Cloud image against a local Redis.
   */
  DURABULL_ALLOW_INTERNAL_REDIS: optionalBoolean,
  DURABULL_REDIS_URL_ENCRYPTION_KEY: optionalString,
  DURABULL_SECRET_ENCRYPTION_KEY: optionalString,
  DURABULL_REDIS_PORT: optionalInt,
  DURABULL_REDIS_URL_DEFAULT: optionalString,
  /**
   * Hostname on which visitors of the public site borrow a demo account (docs/adr/0004), such as
   * `demo.example.com`. Off without it: no route, process or row exists.
   */
  DURABULL_DEMO_HOST: optionalString,
  /** How many visitors can have a demo account at the same time. 10 by default. */
  DURABULL_DEMO_ACCOUNTS: optionalInt,
  /**
   * What the plan of this server allows, such as 512. Demo accounts give way before it is used up.
   * Without it, the limit of the container counts, which not every platform shows.
   */
  DURABULL_DEMO_MEMORY_MB: optionalInt,
  /**
   * Let teams connect a Redis in a private network through the outbound-only connector
   * (docs/adr/0003). Off by default: no route, socket or UI exists without it.
   * `true`, or the ids of the only organizations that may use it, separated by commas.
   * Not released yet, see docs/launch/private-redis-connector.
   */
  DURABULL_CONNECTOR_ENABLED: optionalSwitch,
  /** Disable background jobs for isolated tests or standby deployments. */
  DURABULL_BACKGROUND_ENABLED: optionalBoolean,
  /**
   * Run the background jobs only while holding a lease in PostgreSQL, so that of several
   * processes (old and new during a deploy) exactly one works on them.
   */
  DURABULL_BACKGROUND_LEASE: optionalBoolean,
  /** Time that work in progress gets after SIGTERM. Defaults to 3000. */
  DURABULL_SHUTDOWN_DRAIN_MS: optionalInt,
  DURABULL_ALERT_ENABLED: optionalBoolean,
  DURABULL_ALERT_POLL_INTERVAL_MS: optionalInt,
  DURABULL_ALERT_JOB_RESOLVE_INTERVAL_MS: optionalInt,
  DURABULL_REDIS_HEALTH_HISTORY_ENABLED: optionalBoolean,
  DURABULL_REDIS_HEALTH_RETENTION_DAYS: optionalInt,
  DURABULL_QUEUE_HISTORY_ENABLED: optionalBoolean,
  /** How long the organization activity log is kept. Defaults to 90 days, at most 730. */
  DURABULL_ACTIVITY_RETENTION_DAYS: optionalInt,
  DURABULL_WEBHOOK_ALLOW_HTTP: optionalBoolean,
  LINEAR_OAUTH_CLIENT_ID: optionalString,
  LINEAR_OAUTH_CLIENT_SECRET: optionalString,
  LINEAR_OAUTH_REDIRECT_URI: optionalString,
  LINEAR_OAUTH_ACTOR: linearOauthActorSchema,
  /** Slack app credentials. The Slack integration is available when all three are set. */
  SLACK_CLIENT_ID: optionalString,
  SLACK_CLIENT_SECRET: optionalString,
  SLACK_SIGNING_SECRET: optionalString,
  /** Optional: rejects Events API and interaction payloads addressed to a different Slack app. */
  SLACK_APP_ID: optionalString,
  /** Optional: overrides the OAuth callback derived from APP_BASE_URL. */
  SLACK_OAUTH_REDIRECT_URI: optionalString,
  /** Durabull Cloud subscriptions. Never enable for desktop or self-hosted installs. */
  DURABULL_BILLING_ENABLED: optionalBoolean,
  /** Rollback switch: false stops new purchases while webhooks keep reconciling. */
  DURABULL_BILLING_PURCHASES_ENABLED: optionalBoolean,
  DURABULL_BILLING_TRIALS_ENABLED: optionalBoolean,
  /** Stripe secret API key (sk_test_… for sandboxes). */
  STRIPE_API_KEY: optionalString,
  /** Accepted alias for STRIPE_API_KEY. */
  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  STRIPE_PORTAL_CONFIGURATION_ID: optionalString,
  /** Card-only payment method configuration for Checkout (created by billing-ops stripe-setup). */
  STRIPE_PAYMENT_METHOD_CONFIGURATION_ID: optionalString,
  STRIPE_PRICE_TEAM_MONTHLY: optionalString,
  STRIPE_PRICE_TEAM_ANNUAL: optionalString,
  STRIPE_PRICE_BUSINESS_MONTHLY: optionalString,
  STRIPE_PRICE_BUSINESS_ANNUAL: optionalString,
  /** Comma-separated Stripe Product ids whose contract Prices map to Enterprise. */
  STRIPE_ENTERPRISE_PRODUCT_IDS: optionalString,
  /** JSON object of retained Price ids: {"price_x": "team:month"}. */
  DURABULL_STRIPE_LEGACY_PRICES: optionalString,
})

export type Env = z.infer<typeof envSchema>

function parseEnv(): Env {
  loadEnvFile()
  const result = envSchema.safeParse(process.env)
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid environment variables:\n${issues}`)
  }
  return result.data
}

let cachedEnv: Env | null = null

export function getEnv(options: { refresh?: boolean } = {}): Env {
  if (!cachedEnv || options.refresh) {
    cachedEnv = parseEnv()
  }
  return cachedEnv
}

export const env = getEnv()

export function requireEnv<K extends keyof Env>(key: K, message?: string): NonNullable<Env[K]> {
  const value = env[key]
  if (value === undefined || value === null || value === '') {
    throw new Error(message ?? `${String(key)} is required.`)
  }
  return value as NonNullable<Env[K]>
}
