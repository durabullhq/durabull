/**
 * Worker vars and secrets that are handed to the container. Being explicit keeps
 * bindings and Worker-only settings out of it; env-allowlist.test.ts fails when the
 * application reads a variable that is neither listed here nor excluded on purpose.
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
  'DURABULL_MARKETING_HOSTS',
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
  'DURABULL_DEMO_ENABLED',
  'DURABULL_DEMO_REDIS_MAX_MB',
  'WORKLOAD_REDIS_URL',
  'WORKLOAD_LOG_LEVEL',
  'WORKLOAD_RESET_ON_BOOT',
  'WORKLOAD_NAMESPACE_QUEUES',
  'WORKLOAD_COMPLETED_JOB_RETENTION',
  'WORKLOAD_FAILED_JOB_RETENTION',
  'WORKLOAD_JOB_LOG_RETENTION',
  'WORKLOAD_EVENT_STREAM_MAX_LEN',
  'WORKLOAD_METRICS_MAX_DATA_POINTS',
  'WORKLOAD_HEARTBEAT_MS',
  'MCP_TELEMETRY_LOG',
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
  // Requests always arrive through Cloudflare, whose client address header can be trusted.
  result.TRUST_PROXY ??= 'true'
  return result
}

/** Without these the application refuses to start, so starting it would only repeat the failure. */
const REQUIRED_KEYS = [
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'DURABULL_REDIS_URL_ENCRYPTION_KEY',
  'DURABULL_SECRET_ENCRYPTION_KEY',
] as const satisfies readonly ContainerEnvKey[]

export function missingSettings(env: Record<string, unknown>): string[] {
  const present = collectContainerEnv(env)
  return REQUIRED_KEYS.filter((key) => !present[key]?.trim())
}

/** Values that belong to Render and get new ones here. */
const NOT_COPIED = new Set<string>([
  'NODE_ENV',
  'PORT',
  // The demo's Redis moves into the container and gets its own password.
  'DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING',
  'WORKLOAD_REDIS_URL',
])

/**
 * Which of another platform's variables become secrets here. The test deployment only
 * gets what it needs to start, so it cannot send email, take payments or post to Slack.
 */
export function secretsToCopy(
  source: Record<string, string | undefined>,
  target: 'production' | 'test',
  /** Names already set in wrangler.jsonc, which must not be secrets as well. */
  vars: Record<string, unknown>
): { secrets: Record<string, string>; missing: string[]; ignored: string[] } {
  const wanted = new Set<string>(
    target === 'test'
      ? [...REQUIRED_KEYS, 'DATABASE_MIGRATION_URL']
      : CONTAINER_ENV_KEYS.filter((key) => !NOT_COPIED.has(key) && !(key in vars))
  )
  const secrets: Record<string, string> = {}
  const ignored: string[] = []
  for (const [key, value] of Object.entries(source)) {
    if (!value?.trim()) continue
    if (wanted.has(key)) secrets[key] = value
    else ignored.push(key)
  }
  return { secrets, missing: REQUIRED_KEYS.filter((key) => !secrets[key]), ignored }
}

/** Reasons why a database address that works elsewhere would not work in the container. */
export function databaseUrlProblems(value: string): string[] {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return ['is not a valid address']
  }
  const problems: string[] = []
  if (!/^postgres(ql)?:$/.test(url.protocol)) problems.push('is not a PostgreSQL address')
  if (!url.hostname.includes('.')) problems.push('names a host that only exists inside Render')
  const certificate = url.searchParams.get('sslrootcert')
  if (certificate === 'system') problems.push('contains sslrootcert=system, which the driver cannot read')
  else if (certificate && certificate !== '/etc/ssl/certs/ca-certificates.crt') {
    problems.push('points to a certificate file that is not in the container')
  }
  return problems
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

/** The Wrangler environment selected on a command line, or '' for the top level. */
export function wranglerEnvironment(args: readonly string[]): string {
  for (const [index, arg] of args.entries()) {
    if (arg === '--env' || arg === '-e') return (args[index + 1] ?? '').trim()
    if (arg.startsWith('--env=')) return arg.slice('--env='.length).trim()
  }
  return ''
}

/**
 * Addresses that are baked into the public site when it is built. A test
 * deployment has to send people to its own dashboard, never to production's.
 */
export function resolveDeployPublicEnv(
  args: readonly string[],
  vars: Record<string, string | undefined> = {}
): { target: 'production' | 'test'; env: Record<string, string> } {
  const site = 'https://durabull.io'
  if (wranglerEnvironment(args) === 'production') {
    return {
      target: 'production',
      env: { NEXT_PUBLIC_SITE_URL: site, NEXT_PUBLIC_WEB_APP_URL: 'https://app.durabull.io' },
    }
  }
  const dashboard = new URL(vars.APP_BASE_URL ?? '')
  if (/(^|\.)durabull\.io$/.test(dashboard.hostname) && !dashboard.hostname.includes('beta')) {
    throw new Error('The test deployment must not use the production dashboard address')
  }
  return {
    target: 'test',
    env: {
      NEXT_PUBLIC_SITE_URL: site,
      NEXT_PUBLIC_WEB_APP_URL: dashboard.origin,
      // The IDs are kept in the same file for production. Visits to a test must not count there.
      NEXT_PUBLIC_POSTHOG_KEY: '',
      POSTHOG_KEY: '',
      NEXT_PUBLIC_GA_MEASUREMENT_ID: '',
      GA_MEASUREMENT_ID: '',
    },
  }
}

/** Describes a build of the public site, so that it is never deployed to another target. */
export function publicBuild(vars: Record<string, string | undefined>): string {
  const analytics =
    vars.NEXT_PUBLIC_POSTHOG_KEY?.trim() && vars.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim()
  const dashboard = vars.NEXT_PUBLIC_WEB_APP_URL || 'https://app.durabull.io'
  return `${dashboard} ${analytics ? 'with' : 'without'} analytics`
}

/**
 * Size of the container. Memory and disk are billed for as long as it runs, CPU
 * only while it is used, so a higher CPU limit costs nothing when idle.
 */
export function containerInstance(env: Record<string, unknown>): {
  vcpu: number
  memoryMib: number
  diskMb: number
} {
  const read = (key: string, fallback: number) => {
    const value = Number(env[key])
    return Number.isFinite(value) && value > 0 ? value : fallback
  }
  return {
    vcpu: read('DURABULL_CONTAINER_VCPU', 0.5),
    memoryMib: read('DURABULL_CONTAINER_MEMORY_MIB', 512),
    diskMb: read('DURABULL_CONTAINER_DISK_MB', 2000),
  }
}
