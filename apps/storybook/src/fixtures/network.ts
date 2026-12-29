import { delay, HttpResponse, http } from 'msw'
import { setupWorker } from 'msw/browser'
import { activity } from './activity'
import { metrics, redisHealth } from './analytics'
import { billingInvoices, billingOverview, freeLimits, serviceAccounts } from './billing'
import {
  connections,
  counts,
  destinations,
  discovery,
  event,
  job,
  jobs,
  members,
  organizationFixture,
  queues,
  rule,
  rules,
  scheduler,
  user,
  workers,
} from './data'
import { failedJobGroupsFixture } from './failed-job-groups'
import { jobDependenciesFixture } from './job-dependencies'
import { queueHistoryFixture } from './queue-history'
import { releases } from './releases'

export type FixtureState =
  | 'ready'
  | 'empty'
  | 'empty-connections'
  | 'no-alerts'
  | 'no-alerts-no-recipient'
  | 'no-alerts-late'
  | 'no-alerts-equal'
  | 'loading'
  | 'error'
let state: FixtureState = 'ready'
const queueIsVisible = async () => {
  while (!document.querySelector('main tbody a[href*="/queues/"]')) await delay(50)
}
let queuesAnswered = Promise.withResolvers<void>()
let updateAvailable = false
const flowControlLimits = {
  globalConcurrency: 8,
  globalRateLimit: { max: 120, durationMs: 60_000 },
}
function flowControlsFixture(rateLimited = true) {
  return {
    ...flowControlLimits,
    rateLimitTtlMs: rateLimited ? 18_400 : 0,
    rateLimited,
    isMaxed: true,
    activeCount: 8,
  }
}

export function setUpdateAvailable(value: boolean) {
  updateAvailable = value
}
/**
 * Plan states for billing UI previews: paused resources on Free, a failed
 * renewal still in its grace period, and Free with its limits reached or not.
 */
export type BillingScenarioFixture =
  | 'team'
  | 'business'
  | 'paused'
  | 'payment-failed'
  | 'free-at-limit'
  | 'disabled'
  | 'free-with-room'
/** Whether the Redis of the staging connection is gone. */
let outageFixture: 'off' | 'soon' | 'suspended' = 'off'
export function setOutageFixture(value: typeof outageFixture) {
  outageFixture = value
}
let billingScenario: BillingScenarioFixture = 'team'
export function setBillingScenario(value: BillingScenarioFixture) {
  billingScenario = value
}
let canManageOrganization = true
/** False previews the page as a member who is neither owner nor admin. */
export function setCanManageOrganization(value: boolean) {
  canManageOrganization = value
}
let isViewer = false
/** True previews the page as someone with the read-only viewer role. */
export function setViewer(value: boolean) {
  isViewer = value
}
function inDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString()
}
function scenarioOverview() {
  const free = {
    ...billingOverview,
    planCode: 'free',
    planName: 'Free',
    subscribedPlanCode: null,
    source: 'free',
    features: [],
    limits: freeLimits,
    subscription: null,
    hasBillingAccount: false,
    trialEligible: true,
    trialOfferDays: 14,
  }
  switch (billingScenario) {
    case 'disabled':
      return { enabled: false, planCode: 'self_hosted' }
    case 'paused':
      return {
        ...free,
        usage: { ...billingOverview.usage, 'connections.enabled': 1 },
        overLimit: [],
        suspended: [{ kind: 'connection', id: 'demo-staging', since: '2026-11-01T00:00:00Z' }],
        allocation: {
          'connections.enabled': [
            {
              id: 'demo-redis',
              kind: 'connection',
              name: 'Production',
              suspended: false,
              pinned: false,
            },
            {
              id: 'demo-staging',
              kind: 'connection',
              name: 'Staging',
              suspended: true,
              pinned: false,
            },
          ],
          'members.reserved': [],
          'alerts.enabled': [],
          'alerts.destinations': [],
          'service_accounts.enabled': [],
        },
      }
    case 'payment-failed':
      return {
        ...billingOverview,
        source: 'payment_grace',
        notices: ['payment_failed'],
        graceExpiresAt: inDays(5),
        subscription: { ...billingOverview.subscription, status: 'past_due', interval: 'month' },
      }
    case 'business':
      return {
        ...billingOverview,
        planCode: 'business',
        planName: 'Business',
        subscribedPlanCode: 'business',
        features: [...billingOverview.features, 'members.viewer_role', 'activity.audit_log'],
        subscription: { ...billingOverview.subscription, planCode: 'business' },
      }
    case 'free-at-limit':
      return {
        ...free,
        usage: {
          'connections.enabled': 1,
          'members.reserved': 1,
          'alerts.enabled': 3,
          'alerts.destinations': 1,
          'service_accounts.enabled': 0,
        },
      }
    case 'free-with-room':
      return {
        ...free,
        usage: {
          'connections.enabled': 1,
          'members.reserved': 1,
          'alerts.enabled': 1,
          'alerts.destinations': 0,
          'service_accounts.enabled': 0,
        },
      }
    default:
      return billingOverview
  }
}
export type ConnectorFixture = 'off' | 'waiting' | 'online' | 'failing' | 'offline' | 'revoked'
let connectorFixture: ConnectorFixture = 'off'
export function setConnectorFixture(value: ConnectorFixture) {
  connectorFixture = value
}
export const connectorTokenFixture =
  'dbrc_00000000-0000-7000-8000-000000000000_example-token-shown-once-0123456789abcdef'
function connectorStatus() {
  const seen = connectorFixture !== 'waiting'
  return {
    connectionId: 'demo-staging',
    state:
      connectorFixture === 'off'
        ? 'waiting'
        : connectorFixture === 'failing'
          ? 'online'
          : connectorFixture,
    enabled: true,
    suspended: false,
    lastSeenAt: seen ? new Date(Date.now() - 12 * 60_000).toISOString() : null,
    version: seen ? '1.0.0' : null,
    tokenCreatedAt: '2026-11-01T00:00:00Z',
  }
}
/** Slack integration preview: which state Settings → Integrations shows. */
export type SlackFixture = 'connected' | 'disconnected' | 'locked' | 'unconfigured' | 'revoked'
let slackFixture: SlackFixture = 'connected'
export function setSlackFixture(value: SlackFixture) {
  slackFixture = value
}
const slackInstallationFixture = {
  id: 'demo-slack',
  organizationId: 'demo-org',
  status: 'active',
  statusReason: null,
  slackTeamId: 'T0DEMO',
  slackTeamName: 'Acme',
  slackTeamUrl: 'https://acme.slack.com/',
  botUserId: 'U0DURABULL',
  scopes:
    'chat:write,chat:write.public,channels:read,groups:read,commands,users:read,users:read.email,usergroups:read,links:read,links:write',
  missingScopes: [],
  actionsEnabled: true,
  unfurlsEnabled: true,
  slackDestinationCount: 1,
  lastValidatedAt: '2026-11-12T09:00:00Z',
  createdAt: '2026-11-12T09:00:00Z',
  updatedAt: '2026-11-12T09:00:00Z',
}
function slackFixtureResponse(path: string) {
  if (path.endsWith('/channels'))
    return {
      channels: [
        { id: 'C0ALERTS', name: 'alerts', isPrivate: false, isMember: true, isArchived: false },
        { id: 'C0DEPLOY', name: 'deploys', isPrivate: false, isMember: false, isArchived: false },
        {
          id: 'G0ONCALL',
          name: 'oncall-private',
          isPrivate: true,
          isMember: true,
          isArchived: false,
        },
        { id: 'G0FIN', name: 'finance', isPrivate: true, isMember: false, isArchived: false },
      ],
      truncated: false,
    }
  if (path.endsWith('/user-groups'))
    return { userGroups: [{ id: 'S0ONCALL', handle: 'oncall', name: 'On-call engineers' }] }
  if (path.endsWith('/manifest'))
    return {
      manifest: {
        display_information: { name: 'Durabull' },
        oauth_config: {
          redirect_urls: ['https://durabull.example.com/api/integrations/slack/callback'],
        },
      },
    }
  return {
    configured: slackFixture !== 'unconfigured',
    entitled: slackFixture !== 'locked',
    installation:
      slackFixture === 'connected'
        ? slackInstallationFixture
        : slackFixture === 'revoked'
          ? { ...slackInstallationFixture, status: 'revoked', statusReason: 'app_uninstalled' }
          : null,
  }
}
export function setFixtureState(next: FixtureState) {
  // Storybook can load a story twice; a request that waits for the first must not hang.
  queuesAnswered.resolve()
  queuesAnswered = Promise.withResolvers<void>()
  state = next
}
export const appConfig = {
  authless: false,
  envConnections: false,
  persistence: 'postgres',
  stateless: false,
  environment: 'storybook',
  posthog: { enabled: false, key: null, host: '/ingest', uiHost: '' },
  telemetry: {
    enabled: false,
    collectionRequired: false,
    dedupeIdentifiedPosthogEvents: false,
    disclosureUrl: 'https://durabull.io/privacy',
    deployment: 'self_hosted',
    distribution: 'unknown',
  },
  billing: { enabled: true },
  weeklyEmail: { enabled: true },
  email: { enabled: true },
  outboundAddresses: ['203.0.113.7', '198.51.100.0/24'],
  version: {
    version: 'storybook',
    buildId: 'public-preview',
    buildTime: null,
    releaseChannel: 'development',
    update: { required: false, reason: 'up_to_date' },
  },
}
function readFixture(path: string, url: URL): unknown {
  const list = <T>(items: T[]) => (state === 'empty' ? [] : items)
  // A public site without statistics, whose demo runs in the browser alone.
  if (path === '/site-config') return { posthogKey: null, gaMeasurementId: null, liveDemoUrl: null }
  if (path === '/app/config' || path === '/app/version')
    return path.endsWith('version')
      ? {
          ...appConfig.version,
          update: {
            required: updateAvailable,
            reason: updateAvailable ? 'build_mismatch' : 'up_to_date',
          },
        }
      : {
          ...appConfig,
          connectors: connectorFixture !== 'off',
          email: { enabled: state !== 'no-alerts-no-recipient' },
        }
  if (path.startsWith('/mcp/oauth-consent/'))
    return {
      clientId: 'demo-assistant',
      name: 'Demo assistant',
      icon: null,
      disabled: false,
      scopes: ['openid', 'mcp:jobs:read', 'mcp:jobs:retry'],
    }
  if (path === '/user-settings/weekly-email')
    return { enabled: true, subscribed: true, emailVerified: true }
  if (path === '/session')
    return {
      user,
      organization: organizationFixture,
      session: { activeOrganizationId: 'demo-org' },
    }
  if (path === '/connections')
    return {
      canManage: canManageOrganization && !isViewer,
      canOperate: !isViewer,
      connections:
        state === 'empty-connections'
          ? []
          : connections.map((connection) => ({
              ...connection,
              enabled: true,
              kind:
                connectorFixture !== 'off' && connection.id === 'demo-staging'
                  ? 'connector'
                  : undefined,
              suspended: billingScenario === 'paused' && connection.id === 'demo-staging',
              unreachable:
                outageFixture !== 'off' && connection.id === 'demo-staging'
                  ? {
                      since: '2026-12-01T12:00:00Z',
                      suspendsAt: outageFixture === 'soon' ? '2026-12-09T12:00:00Z' : null,
                      suspendedAt: outageFixture === 'suspended' ? '2026-12-09T12:00:00Z' : null,
                    }
                  : null,
            })),
    }
  if (path.startsWith('/connectors/')) return { connector: connectorStatus() }
  if (path.startsWith('/connections/')) return { connection: connections[0], ...connections[0] }
  if (path === '/team/members') {
    // The person looking is always a member, also of an otherwise empty organization.
    const [self, ...others] = members
    return { members: [isViewer ? { ...self, role: 'viewer' } : self, ...list(others)] }
  }
  // The entitlement lookup is a subset of the overview, so one fixture serves both.
  if (path === '/billing' || path === '/billing/entitlement') return scenarioOverview()
  if (path === '/billing/invoices') return state === 'empty' ? { invoices: [] } : billingInvoices
  if (path === '/service-accounts')
    return state === 'empty' ? { ...serviceAccounts, serviceAccounts: [] } : serviceAccounts
  if (path === '/activity') return state === 'empty' ? { ...activity, entries: [] } : activity
  if (path.startsWith('/invitations/'))
    return {
      invitation: {
        id: 'demo-invite',
        email: 'alex@example.com',
        role: 'member',
        status: 'pending',
        expiresAt: '2099-01-01T00:00:00Z',
      },
      organization: organizationFixture,
      inviter: user,
    }
  if (path.endsWith('/alerts/summary'))
    return {
      connections: connections.map((c) => ({
        ...c,
        connectionId: c.id,
        connectionName: c.name,
        openCount: 1,
        firingCount: 1,
        acknowledgedCount: 0,
        open: 1,
        firing: 1,
        acknowledged: 0,
      })),
      totals: { open: 2, firing: 2, acknowledged: 0 },
      openCount: 2,
      firingCount: 2,
      acknowledgedCount: 0,
    }
  if (path.endsWith('/alerts/destinations'))
    return {
      destinations: state === 'no-alerts-no-recipient' ? [] : list(destinations),
      canManage: canManageOrganization && !isViewer,
    }
  if (path.startsWith('/integrations/slack')) return slackFixtureResponse(path)
  if (path.includes('/integrations/linear'))
    return {
      integration: null,
      canManage: canManageOrganization,
      teams: [],
      projects: [],
      states: [],
      priorities: [],
    }
  if (path.endsWith('/alerts/events'))
    return { events: list([event]), total: state === 'empty' ? 0 : 1, hasMore: false }
  if (path.endsWith('/alerts/suggestions'))
    return {
      hasSchedules: true,
      mostWaiting: 4200,
      mostFailuresLastHour: 7,
      mostFailuresTenMinutes: 3,
      failuresEstimated: false,
      failuresUnclear: false,
      problem: null,
    }
  if (path.endsWith('/alerts/rules'))
    return { rules: state.startsWith('no-alerts') ? [] : list(rules) }
  if (path.includes('/alerts/rules/')) return { rule }
  if (path.endsWith('/discovery')) return discovery
  if (path.endsWith('/can-delete'))
    return { canDelete: true, reason: null, jobCounts: counts, workers: [], totalJobs: 0 }
  if (path.endsWith('/failed-groups')) return failedJobGroupsFixture(state === 'empty')
  if (/\/jobs\/[^/]+\/dependencies$/.test(path))
    return jobDependenciesFixture(url, state === 'empty')
  if (path.endsWith('/stacktraces'))
    return {
      items: [{ attemptNumber: 3, stacktrace: job.stacktrace[0], isLatest: true }],
      total: 1,
      count: 1,
      page: 1,
      totalPages: 1,
      hasMore: false,
    }
  if (path.endsWith('/logs') || path.endsWith('/logs/tail'))
    return {
      logs: ['Preparing receipt for order-1042', 'Demo email provider returned HTTP 503'],
      count: 2,
      total: 2,
      start: 0,
      end: 2,
      hasMore: false,
    }
  if (/\/jobs\/[^/]+$/.test(path)) return job
  if (path.endsWith('/jobs')) {
    const filtered = list(jobs).filter(
      (j) => !url.searchParams.get('status') || j.status === url.searchParams.get('status')
    )
    return { jobs: filtered, total: filtered.length, hasMore: false, nextCursor: null }
  }
  if (path.includes('/scheduled-jobs')) {
    if (/\/queue\/[^/]+\/[^/]+$/.test(path)) return { scheduler }
    return { scheduledJobs: list([scheduler]), total: 1 }
  }
  if (path.endsWith('/workers'))
    return {
      workers: list(workers),
      queues: list(queues),
      totalWorkers: state === 'empty' ? 0 : workers.length,
      totalQueues: state === 'empty' ? 0 : queues.length,
    }
  if (path.endsWith('/redis-keys/search'))
    return {
      keys: list([
        {
          key: 'bull:email:receipts:meta',
          name: 'bull:email:receipts:meta',
          type: 'hash',
          ttl: -1,
          memoryUsage: 256,
        },
      ]),
      cursor: '0',
      nextCursor: '0',
      hasMore: false,
      total: 1,
    }
  if (path.includes('/redis-keys/value/'))
    return { key: 'bull:email:receipts:meta', type: 'hash', ttl: -1, value: { version: '5.0.0' } }
  if (path.includes('/redis-health'))
    return state === 'empty'
      ? {
          ...redisHealth,
          latest: null,
          series: [],
          range: { ...redisHealth.range, sampledBuckets: 0, coveragePercent: 0 },
        }
      : redisHealth
  if (path.endsWith('/metrics/queue-history') || /\/queues\/[^/]+\/history$/.test(path))
    return queueHistoryFixture({
      windowMinutes: Number(url.searchParams.get('windowMinutes') ?? 1_440),
      compare: url.searchParams.get('compare') === 'true',
      empty: state === 'empty',
    })
  if (path.endsWith('/metrics') && path.includes('/queues/')) return metrics
  if (path.endsWith('/metrics'))
    return {
      metrics: list([metrics]),
      total: 1,
      page: 1,
      pageSize: 25,
      totalPages: 1,
      hasMore: false,
    }
  if (path.endsWith('/queues')) {
    const filtered = list(queues).filter(
      (q) =>
        q.name.includes(url.searchParams.get('search') ?? '') &&
        (!url.searchParams.get('status') || q.status === url.searchParams.get('status'))
    )
    return {
      queues: filtered,
      total: filtered.length,
      page: 1,
      pageSize: 25,
      totalPages: 1,
      totalJobCounts:
        state === 'empty' ? Object.fromEntries(Object.keys(counts).map((key) => [key, 0])) : counts,
      discovery,
    }
  }
  if (path.endsWith('/flow-controls')) return flowControlsFixture()
  if (/\/queues\/[^/]+$/.test(path))
    return { ...queues[0], workers, scheduledJobsCount: 1, flowControls: flowControlLimits }
  throw new Error(`Missing Storybook fixture: ${path}`)
}
/** Public repository metadata behind the GitHub star count. */
export const githubStargazers = 2_480
export const worker = setupWorker(
  http.get('https://api.github.com/repos/:owner/:repo', () =>
    HttpResponse.json({ stargazers_count: githubStargazers })
  ),
  http.get('https://api.github.com/repos/:owner/:repo/releases', () =>
    HttpResponse.json(
      releases.map(({ tag, publishedAt, notes, url }) => ({
        tag_name: tag,
        published_at: publishedAt,
        body: notes,
        html_url: url,
      }))
    )
  ),
  http.all('*/api/*', async ({ request }) => {
    const url = new URL(request.url)
    const path = decodeURIComponent(url.pathname.slice(4))
    const infrastructure = [
      '/app/config',
      '/app/version',
      '/session',
      '/connections',
      '/team/members',
    ].includes(path)
    if (!infrastructure && state === 'loading') await delay(60_000)
    if (!infrastructure && state === 'error')
      return HttpResponse.json(
        { error: 'Demo connection unavailable. Try again.' },
        { status: 503 }
      )
    // After the queues page stopped waiting for the offer, or while it still waits.
    if (state === 'no-alerts-late' || state === 'no-alerts-equal') {
      if (path.endsWith('/queues')) queuesAnswered.resolve()
      if (path.endsWith('/alerts/rules')) {
        await queuesAnswered.promise
        // By the clock it could still be in time on a slow machine. The page shows no queue before it
        // stopped waiting.
        if (state === 'no-alerts-late') await queueIsVisible()
        await delay(50)
      }
    }
    // Flow-controls writes return the queue's state, which the dialog writes into its cache.
    if (request.method !== 'GET' && path.includes('/flow-controls'))
      return HttpResponse.json(flowControlsFixture(!path.endsWith('/clear-rate-limit')))
    if (request.method === 'PUT' && path === '/user-settings/weekly-email')
      return HttpResponse.json(await request.json())
    if (request.method !== 'GET' && path.startsWith('/connectors')) {
      if (path.endsWith('/rotate')) setConnectorFixture('waiting')
      if (path.endsWith('/revoke')) setConnectorFixture('revoked')
      return HttpResponse.json(
        path.endsWith('/check')
          ? connectorFixture === 'failing'
            ? {
                ok: false,
                message:
                  'The connector is online, but cannot reach Redis. Check its REDIS_URL and log.',
              }
            : { ok: true, latencyMs: 14 }
          : { success: true, connection: connections[1], token: connectorTokenFixture }
      )
    }
    // The result accounts for every job of the group that was confirmed.
    if (request.method === 'POST' && path.endsWith('/failed-groups/retry')) {
      const { failures } = (await request.json()) as { failures: string[] }
      const skipped = failures.length > 3 ? 3 : 0
      return HttpResponse.json({
        requested: failures.length,
        retried: failures.length - skipped,
        skipped,
        failed: 0,
        unconfirmed: 0,
        remaining: 0,
        errors: [],
      })
    }
    if (request.method !== 'GET')
      return HttpResponse.json({
        success: true,
        message: 'Simulated in Storybook',
        rule,
        event,
        destination: destinations[0],
        connection: connections[0],
        scheduler,
        jobId: 'demo-new-job',
        queueName: 'email:receipts',
        jobName: 'send-receipt',
        removed: 1,
        totalRemoved: 1,
        failed: 0,
      })
    if (path === '/activity/export')
      return new HttpResponse('Time (UTC),Who,Action\r\n', {
        headers: { 'Content-Type': 'text/csv; charset=utf-8' },
      })
    try {
      return HttpResponse.json(readFixture(path, url) as Record<string, unknown>)
    } catch (error) {
      console.error(error)
      return HttpResponse.json({ error: String(error) }, { status: 501 })
    }
  })
)
let started: Promise<unknown> | undefined
export function startFixtures() {
  // Relative URL keeps the catalog deployable beneath any public path.
  started ??= worker.start({
    quiet: true,
    serviceWorker: { url: new URL('mockServiceWorker.js', document.baseURI).href },
    onUnhandledRequest(request) {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/ingest') || url.origin !== location.origin)
        throw new Error(`Public Storybook blocked unexpected request: ${url.origin}${url.pathname}`)
    },
  })
  return started
}
