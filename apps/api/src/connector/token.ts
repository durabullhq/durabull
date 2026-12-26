import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { formatConnectorToken } from '@durabull/redis-connector/protocol'

/** Plain SHA-256 is enough: the input is 256 random bits, so there is nothing to guess. */
export function hashConnectorSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

export function createConnectorSecret(): { hash: string; token: (connectionId: string) => string } {
  const secret = randomBytes(32).toString('base64url')
  return {
    hash: hashConnectorSecret(secret),
    token: (connectionId) => formatConnectorToken(connectionId, secret),
  }
}

const NO_HASH = '0'.repeat(64)

/** Does the same work whether or not there is a hash to compare with. */
export function matchesConnectorHash(actual: string, stored: string | undefined): boolean {
  const equal = timingSafeEqual(Buffer.from(actual), Buffer.from(stored ?? NO_HASH))
  return equal && stored !== undefined
}
