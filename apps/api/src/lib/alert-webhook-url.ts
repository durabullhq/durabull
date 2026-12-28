import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { env } from '@durabull/env'
import { isInternalAddress, isInternalHostname } from './internal-address'

export interface ResolvedWebhookEndpoint {
  hostname: string
  port: number
  protocol: 'http:' | 'https:'
  path: string
  pinnedAddress: string
}

function isHttpAllowed(): boolean {
  return env.DURABULL_WEBHOOK_ALLOW_HTTP === true || env.NODE_ENV === 'development'
}

function assertAllowedProtocol(parsed: URL): void {
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isHttpAllowed())) {
    throw new WebhookUrlError('Webhook URL must use HTTPS.')
  }
}

function assertAllowedHostname(hostname: string): void {
  if (isInternalHostname(hostname)) {
    throw new WebhookUrlError('Webhook URL hostname is not allowed.')
  }
}

function assertAllowedAddresses(addresses: string[]): string {
  if (addresses.length === 0) {
    throw new WebhookUrlError('Webhook URL hostname could not be resolved.')
  }

  for (const address of addresses) {
    if (isInternalAddress(address)) {
      throw new WebhookUrlError('Webhook URL must not target private or local IP addresses.')
    }
  }

  return addresses[0]!
}

export function normalizeWebhookUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl)
  parsed.hash = ''
  return parsed.toString()
}

export function getWebhookDeliveryTarget(rawUrl: string): string {
  const parsed = new URL(rawUrl)
  parsed.hash = ''
  return `${parsed.origin}${parsed.pathname}${parsed.search}`
}

/** Everything that can be said about the address without asking the network. */
export function parseAllowedWebhookUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(normalizeWebhookUrl(rawUrl))
  } catch {
    throw new WebhookUrlError('Webhook URL must be a valid URL.')
  }

  assertAllowedProtocol(parsed)

  if (parsed.username || parsed.password) {
    throw new WebhookUrlError('Webhook URL must not include credentials.')
  }

  const hostname = parsed.hostname.toLowerCase()
  assertAllowedHostname(hostname)
  if (isIP(hostname) !== 0 && isInternalAddress(hostname)) {
    throw new WebhookUrlError('Webhook URL must not target private or local IP addresses.')
  }
  return parsed
}

export async function resolveAllowedWebhookEndpoint(
  rawUrl: string
): Promise<ResolvedWebhookEndpoint> {
  const parsed = parseAllowedWebhookUrl(rawUrl)
  const hostname = parsed.hostname.toLowerCase()

  const port = parsed.port !== '' ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
  const path = `${parsed.pathname}${parsed.search}`

  if (isIP(hostname) !== 0) {
    return {
      hostname,
      port,
      protocol: parsed.protocol as 'http:' | 'https:',
      path,
      pinnedAddress: hostname,
    }
  }

  let addresses: string[]
  try {
    const result = await lookup(hostname, { all: true, verbatim: true })
    addresses = result.map((entry) => entry.address)
  } catch {
    throw new WebhookUrlError('Webhook URL hostname could not be resolved.')
  }

  const pinnedAddress = assertAllowedAddresses(addresses)

  return {
    hostname,
    port,
    protocol: parsed.protocol as 'http:' | 'https:',
    path,
    pinnedAddress,
  }
}

export async function assertAllowedWebhookUrl(rawUrl: string): Promise<void> {
  await resolveAllowedWebhookEndpoint(rawUrl)
}

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebhookUrlError'
  }
}
