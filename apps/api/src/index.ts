import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  backgroundLeaseRepository,
  closeDb,
  demoAccountRepository,
  getEnvRedisConnections,
  redisConnectionRepository,
  shouldUseEnvConnections,
  verifySecretEncryptionKeyParity,
} from '@durabull/dal'
import { isEmailConfigured } from '@durabull/email'
import { env } from '@durabull/env'
import type { Server } from 'bun'
import { serveStatic } from 'hono/bun'
import { createApiApp } from './app'
import { getBillingConfig } from './billing/config'
import { syncStoredEnforcement } from './billing/entitlements'
import { startBillingLifecycle, stopBillingLifecycle } from './billing/lifecycle'
import { ConnectorGateway, startConnectorGateway } from './connector'
import type { ConnectorSocketData } from './connector/gateway'
import { startAlertMonitor, stopAlertMonitor } from './lib/alert-monitor'
import { unwrittenActivity } from './activity/recorder'
import { startActivityCleanupJob, stopActivityCleanupJob } from './activity/retention'
import { isAuthlessMode } from './lib/authless'
import { type BackgroundLeaseHandle, keepBackgroundLease } from './lib/background-lease'
import {
  drainBackgroundTasks,
  runGracefulShutdown,
  setBackgroundOwner,
  startBackgroundOwnership,
  stopBackgroundWork,
} from './lib/background-tasks'
import { startRedisHealthCleanupJob, stopRedisHealthCleanupJob } from './lib/redis-health-cleanup'
import {
  getRedisHealthRetentionDays,
  isRedisHealthHistoryEnabled,
} from './lib/redis-health-history'
import { startTelemetryHeartbeat, stopTelemetryHeartbeat } from './lib/telemetry-heartbeat'
import { startWeeklyEmail, stopWeeklyEmail } from './lib/weekly-email'
import { unwrittenMcpAuditEvents } from './mcp/audit/mcp-audit'
import { shutdownMcpAnalytics } from './mcp/observability/posthog-mcp'

process.on('unhandledRejection', (reason) => {
  console.error('[process] Unhandled promise rejection:', reason)
})

process.on('uncaughtException', (error) => {
  console.error('[process] Uncaught exception:', error)
})

let shutdownPromise: Promise<void> | null = null
let connectorGateway: ConnectorGateway | null = null
let backgroundLease: BackgroundLeaseHandle | null = null

function stopBackgroundLoops(): void {
  stopAlertMonitor()
  stopRedisHealthCleanupJob()
  stopActivityCleanupJob()
  stopBillingLifecycle()
  stopTelemetryHeartbeat()
  stopWeeklyEmail()
}

async function shutdown(reason: NodeJS.Signals): Promise<void> {
  if (shutdownPromise) return shutdownPromise

  shutdownPromise = (async () => {
    console.log(`[shutdown] Received ${reason}, stopping alert monitor...`)

    try {
      await runGracefulShutdown({
        stopLoops: () => {
          stopBackgroundWork()
          connectorGateway?.beginDrain()
          stopBackgroundLoops()
        },
        drain: drainBackgroundTasks,
        unwritten: () => ({
          'activity entries': unwrittenActivity(),
          'MCP audit events': unwrittenMcpAuditEvents(),
        }),
        releaseOwnership: async (drained) => {
          if (drained) await backgroundLease?.release()
          else backgroundLease?.abandon()
        },
        shutdownAnalytics: shutdownMcpAnalytics,
        closeDb: async () => {
          await connectorGateway?.stop()
          await closeDb()
        },
        drainTimeoutMs: env.DURABULL_SHUTDOWN_DRAIN_MS ?? 3_000,
        analyticsTimeoutMs: 1_000,
      })
      process.exit(0)
    } catch (error) {
      console.error('[shutdown] Failed to close database cleanly:', error)
      process.exit(1)
    }
  })()

  return shutdownPromise
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void shutdown(signal)
  })
}

if (!process.stdin.isTTY) {
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    if (chunk.includes('__durabull_shutdown__')) {
      void shutdown('SIGTERM')
    }
  })
}

// Create the API app
const { app } = await createApiApp()
if (env.DATABASE_URL && env.DURABULL_CLOUD) {
  await redisConnectionRepository.verifyEncryptionKeyParity()
  await verifySecretEncryptionKeyParity()
}
if (env.DURABULL_CLOUD && !env.DURABULL_DEMO_HOST) {
  // The demo cleans up after itself, but not once it is switched off (docs/adr/0004).
  void demoAccountRepository
    .remove({ createdBefore: new Date() })
    .catch((error) => console.error('[demo] Could not remove old demo accounts:', error))
}
connectorGateway = await startConnectorGateway()
const backgroundEnabled = env.DURABULL_BACKGROUND_ENABLED !== false
const startBackgroundLoops = () =>
  startBackgroundOwnership(backgroundEnabled, {
    syncStoredEnforcement,
    startAlertMonitor,
    startRedisHealthCleanupJob,
    startActivityCleanupJob,
    startBillingLifecycle,
    startTelemetryHeartbeat,
    startWeeklyEmail,
  })
if (backgroundEnabled && env.DURABULL_BACKGROUND_LEASE && env.DATABASE_URL) {
  backgroundLease = keepBackgroundLease({
    store: backgroundLeaseRepository,
    start: startBackgroundLoops,
    stop: stopBackgroundLoops,
  })
  setBackgroundOwner(backgroundLease)
} else {
  await startBackgroundLoops()
}

// Serve static files from web app build (for production)
const webDistPath = join(import.meta.dir, '../../web/dist')
const hasWebBuild = existsSync(webDistPath)
const HTML_CACHE_CONTROL = 'no-store, no-cache, must-revalidate, max-age=0'

if (hasWebBuild) {
  // Serve static assets with immutable cache headers (hashed filenames)
  app.use(
    '/assets/*',
    serveStatic({
      root: webDistPath,
      onFound: (_path, c) => {
        c.header('Cache-Control', 'public, max-age=31536000, immutable')
      },
    })
  )

  // Serve other static files (favicons, etc.)
  app.use(
    '*',
    serveStatic({
      root: webDistPath,
      onFound: (path, c) => {
        if (path.endsWith('.html')) {
          c.header('Cache-Control', HTML_CACHE_CONTROL)
        }
      },
    })
  )

  // SPA fallback - serve index.html for all unmatched routes
  app.get(
    '*',
    serveStatic({
      root: webDistPath,
      path: 'index.html',
      onFound: (_path, c) => {
        c.header('Cache-Control', HTML_CACHE_CONTROL)
      },
    })
  )
}

// Re-export the API type for RPC client
export type { ApiType } from './app'

// Port: 3000 for production, 3001 for development
const port = env.PORT ?? (env.NODE_ENV === 'production' ? 3000 : 3001)

const emailBanner = isEmailConfigured()
  ? '📧 Email: Resend configured'
  : '⚠️  Email: Not configured (RESEND_API_KEY missing)'

const dbBanner = env.DATABASE_URL ? '🐘 DB:     PostgreSQL' : '🪶 DB:     PGlite (local)'
const envConnectionCount = shouldUseEnvConnections() ? getEnvRedisConnections().length : 0
const authBanner = isAuthlessMode() ? '🔐 Auth:   Authless' : '🔐 Auth:   Better Auth'
const connectionsBanner = shouldUseEnvConnections()
  ? `🔌 Connections: Env (${envConnectionCount})`
  : '🔌 Connections: DB'
const alertBanner = !backgroundEnabled
  ? '🔔 Alerts: Disabled (standby mode)'
  : env.DURABULL_ALERT_ENABLED === false
    ? '🔔 Alerts: Disabled'
    : `🔔 Alerts: Monitor active (${Math.round((env.DURABULL_ALERT_POLL_INTERVAL_MS ?? 60000) / 1000)}s)`
const redisHealthBanner = !backgroundEnabled
  ? '📈 Redis health: Cleanup disabled (standby mode)'
  : isRedisHealthHistoryEnabled()
    ? `📈 Redis health: History active (${getRedisHealthRetentionDays()}d retention)`
    : '📈 Redis health: History disabled'
const billingConfig = getBillingConfig()
const billingBanner = billingConfig.enabled
  ? `💳 Billing: Stripe ${billingConfig.stripe.livemode ? 'live' : 'sandbox'}${billingConfig.purchasesEnabled ? '' : ' (purchases paused)'}`
  : '💳 Billing: Disabled (self-hosted: all local features available)'
const connectorBanner = connectorGateway ? '\n🔒 Private Redis connectors: Enabled' : ''
const authlessProductionWarning =
  isAuthlessMode() && env.NODE_ENV === 'production'
    ? '⚠️  WARNING: Authless mode is enabled in production. Restrict network access to trusted environments only.'
    : null

const webBanner = hasWebBuild
  ? `🌐 Web:    http://localhost:${port}`
  : Bun.isStandaloneExecutable
    ? '🌐 Web:    Served separately'
    : '⚠️  Web: Run "bun run build" first'

console.log(`
🚀 Durabull API Server
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📡 API:    http://localhost:${port}/api
🔌 MCP:    http://localhost:${port}/mcp
🏥 Health: http://localhost:${port}/api/health
${dbBanner}
${authBanner}
${connectionsBanner}
${alertBanner}
${redisHealthBanner}
${billingBanner}
${emailBanner}${connectorBanner}
${authlessProductionWarning ? `${authlessProductionWarning}` : ''}
${webBanner}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`)

/** For a server that serves more than the API and so has to do its own routing. */
export { app, connectorGateway }

export default {
  port,
  fetch: connectorGateway
    ? (request: Request, server: Server<ConnectorSocketData>) =>
        connectorGateway && ConnectorGateway.handles(request)
          ? connectorGateway.upgrade(request, server)
          : app.fetch(request, server)
    : app.fetch,
  // Bun only accepts WebSockets when this is there.
  ...(connectorGateway ? { websocket: connectorGateway.websocket } : {}),
}
