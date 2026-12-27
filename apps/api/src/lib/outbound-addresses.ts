import { isIP } from 'node:net'
import { env } from '@durabull/env'

let cached: { raw: string | undefined; addresses: string[] } | null = null

/**
 * Read the addresses this deployment connects to Redis from, as its operator lists them in
 * `DURABULL_OUTBOUND_IPS`. An entry that is not an address or a range is left out: customers copy
 * this list into their firewall, so nothing doubtful may reach it.
 */
export function parseOutboundAddresses(raw: string | undefined): {
  addresses: string[]
  ignored: string[]
} {
  const entries = [...new Set((raw ?? '').split(/[\s,]+/).filter(Boolean))]
  return {
    addresses: entries.filter(isAddressOrRange),
    ignored: entries.filter((entry) => !isAddressOrRange(entry)),
  }
}

/** The list for the running process. Problems are reported once, not on every request. */
export function getOutboundAddresses(): string[] {
  const raw = env.DURABULL_OUTBOUND_IPS
  if (!cached || cached.raw !== raw) {
    const { addresses, ignored } = parseOutboundAddresses(raw)
    if (ignored.length > 0) {
      console.warn(
        `[config] DURABULL_OUTBOUND_IPS: ignored ${ignored.length} value(s) that are not an IP address or CIDR range: ${ignored.slice(0, 5).join(' ').slice(0, 200)}`
      )
    }
    cached = { raw, addresses }
  }
  return cached.addresses
}

function isAddressOrRange(entry: string): boolean {
  const [address = '', prefix, ...rest] = entry.split('/')
  // A zone index (`fe80::1%eth0`) only means something on the machine it came from.
  const version = address.includes('%') ? 0 : isIP(address)
  if (version === 0 || rest.length > 0) return false
  // Stands for every address or none, never for this server.
  if (/^[0:.]+$/.test(address)) return false
  // IPv4 written as IPv6, which firewalls treat differently and a prefix makes far too wide.
  if (/^[0:]*:ffff:/i.test(address)) return false
  if (prefix === undefined) return true
  // A wider range is a mistake that would tell customers to open their Redis to almost everyone.
  const [widest, single] = version === 4 ? [8, 32] : [16, 128]
  return /^[1-9]\d{0,2}$/.test(prefix) && Number(prefix) >= widest && Number(prefix) <= single
}
