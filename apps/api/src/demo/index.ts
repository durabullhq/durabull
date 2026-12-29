import { onServerShutdown } from '../lib/background-tasks'
import { DemoAccounts } from './accounts'
import { demoAnalyticsSent } from './analytics'
import type { DemoConfig } from './config'
import { createDemoGate } from './gate'
import { DemoKvStore, findKvBinary } from './kv-store'
import { setDemoDirectory } from './registry'
import { createDemoAuthHandler, createDemoRoutes } from './routes'

const ANALYTICS_LIMIT_MS = 2_000

/**
 * Accounts that visitors of the public site can borrow (docs/adr/0004). This module is only loaded
 * where `DURABULL_DEMO_HOST` is set.
 */
export async function startDemo(config: DemoConfig) {
  const binary = findKvBinary()
  const accounts = new DemoAccounts(
    config,
    (events) => new DemoKvStore(binary ?? '', config.accounts, events)
  )
  // From here on the hostname is closed to customers, whether the accounts work or not.
  setDemoDirectory(accounts)
  try {
    if (!binary) throw new Error('Neither valkey-server nor redis-server is installed')
    await accounts.start()
    console.log(`[demo] Ready on ${config.origin}: ${accounts.status()}`)
  } catch (error) {
    // Visitors get the demo in their browser, and customers notice nothing.
    console.error('[demo] Demo accounts are off:', error instanceof Error ? error.message : error)
  }
  onServerShutdown(async () => {
    await accounts.stop()
    // Background jobs are only handed over after this, and a PostHog that hangs must not delay that.
    await Promise.race([demoAnalyticsSent(), Bun.sleep(ANALYTICS_LIMIT_MS)])
  })

  return {
    accounts,
    gate: createDemoGate(accounts, config, createDemoAuthHandler(accounts, config)),
    routes: createDemoRoutes(accounts, config),
  }
}
