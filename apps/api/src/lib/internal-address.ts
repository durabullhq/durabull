import { BlockList, isIP } from 'node:net'

/** Everything that is not a public unicast address. IPv4 ranges also match `::ffff:a.b.c.d`. */
const INTERNAL_RANGES = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 3], // multicast, reserved
] as const) {
  INTERNAL_RANGES.addSubnet(network, prefix, 'ipv4')
  // NAT64 carries an IPv4 address in its last 32 bits.
  INTERNAL_RANGES.addSubnet(`64:ff9b::${network}`, 96 + prefix, 'ipv6')
}
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['64:ff9b:1::', 48], // local NAT64
  ['100::', 64], // discard-only
  ['2001::', 23], // protocol assignments, Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local
  ['ff00::', 8], // multicast
] as const) {
  INTERNAL_RANGES.addSubnet(network, prefix, 'ipv6')
}

const INTERNAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
])

/** True for private, local and reserved addresses, and for anything that is no IP address. */
export function isInternalAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 0) return true
  return INTERNAL_RANGES.check(address, version === 6 ? 'ipv6' : 'ipv4')
}

export function isInternalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, '')
  return INTERNAL_HOSTNAMES.has(normalized) || normalized.endsWith('.localhost')
}
