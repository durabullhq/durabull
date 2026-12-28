import { shouldUseEnvConnections } from '@durabull/dal'
import { env } from '@durabull/env'
import { isAuthlessMode } from '../lib/authless'

const MINUTE_MS = 60_000
export const IDLE_LIMIT_MS = 30 * MINUTE_MS
export const VISIT_LIMIT_MS = 120 * MINUTE_MS

const DEFAULT_ACCOUNTS = 10
/** Valkey is told how many databases to have, and each account costs a few megabytes. */
const MAX_ACCOUNTS = 50

export interface DemoConfig {
  hostname: string
  /** As browsers send it, such as `https://demo.example.com`. */
  origin: string
  accounts: number
  /** What the whole server may use, or null to ask the operating system. */
  memoryLimitBytes: number | null
}

export function isLocalHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname.endsWith('.localhost')
}

/** Null when this installation has no demo accounts, which is the case unless it asks for them. */
export function readDemoConfig(settings: typeof env = env): DemoConfig | null {
  const host = settings.DURABULL_DEMO_HOST
  if (!host) return null
  if (isAuthlessMode() || shouldUseEnvConnections()) {
    throw new Error('DURABULL_DEMO_HOST needs accounts and connections stored in the database')
  }

  let url: URL
  try {
    url = new URL(`http://${host}`)
  } catch {
    throw new Error('DURABULL_DEMO_HOST has to be a hostname, such as demo.example.com')
  }
  if (url.host !== host.toLowerCase()) {
    throw new Error('DURABULL_DEMO_HOST has to be a hostname, such as demo.example.com')
  }
  const isLocal = isLocalHostname(url.hostname)
  // One host for both would let the credentials of one kind of account work for the other.
  if (settings.APP_BASE_URL && new URL(settings.APP_BASE_URL).hostname === url.hostname) {
    throw new Error('DURABULL_DEMO_HOST has to differ from the host in APP_BASE_URL')
  }

  const accounts = settings.DURABULL_DEMO_ACCOUNTS ?? DEFAULT_ACCOUNTS
  if (accounts < 1 || accounts > MAX_ACCOUNTS) {
    throw new Error(`DURABULL_DEMO_ACCOUNTS has to be between 1 and ${MAX_ACCOUNTS}`)
  }
  return {
    hostname: url.hostname,
    origin: isLocal ? url.origin : `https://${url.hostname}`,
    accounts,
    memoryLimitBytes: settings.DURABULL_DEMO_MEMORY_MB
      ? settings.DURABULL_DEMO_MEMORY_MB * 1024 * 1024
      : null,
  }
}
