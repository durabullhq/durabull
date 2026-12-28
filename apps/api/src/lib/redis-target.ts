import { isIP } from 'node:net'
import { env } from '@durabull/env'
import type { Redis } from 'ioredis'
import { parseURL } from 'ioredis/built/utils'
import { isInternalAddress, isInternalHostname } from './internal-address'

/** The text is ours, so it is safe to log and to show. */
export class InternalRedisAddressError extends Error {
  readonly problem = 'internal_address'

  constructor() {
    super(
      'Durabull Cloud can only connect to Redis at a public address, and this one is private or internal. Use the public address of your Redis.'
    )
    this.name = 'InternalRedisAddressError'
  }
}

/**
 * Durabull Cloud dials for many customers, so a private address would lead into its own network.
 * A self-hosted or desktop Durabull is often in the same network as its Redis and may use any.
 */
export function refusesInternalRedis(): boolean {
  return env.DURABULL_CLOUD === true && env.DURABULL_ALLOW_INTERNAL_REDIS !== true
}

/**
 * Fails when the host does not resolve, or is one that Durabull must not connect to. Reads the URL
 * the way ioredis does, because its query string can name another host or a socket file.
 */
export async function assertRedisTarget(
  connectionUrl: string,
  resolveHostname: (hostname: string) => Promise<string[]>
): Promise<void> {
  const { host, path, sentinels } = parseURL(connectionUrl)
  const refuseInternal = refusesInternalRedis()
  if (typeof host !== 'string' || !host) {
    // ioredis falls back to localhost.
    if (refuseInternal) throw new InternalRedisAddressError()
    return
  }
  if (refuseInternal && (path !== undefined || sentinels !== undefined || isInternalHostname(host)))
    throw new InternalRedisAddressError()

  const addresses = isIP(host) === 0 ? await resolveHostname(host) : [host]
  if (refuseInternal && addresses.some(isInternalAddress)) throw new InternalRedisAddressError()
}

/**
 * ioredis looks the host up again for every connection, and DNS can answer differently by then, so
 * this looks at the address a client really got to.
 */
export function hasForbiddenPeer(redis: Redis): boolean {
  const address = redis.stream?.remoteAddress
  return refusesInternalRedis() && address !== undefined && isInternalAddress(address)
}
