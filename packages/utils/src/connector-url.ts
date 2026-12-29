/** Host of the address below, which every client of such a connection has in its options. */
export const CONNECTOR_REDIS_HOST = 'connector.invalid'

/**
 * Stored instead of a Redis URL for a connection that is reached through the private-network
 * connector (docs/adr/0003). `.invalid` never resolves (RFC 2606), so a release without
 * connectors reports such a connection as unreachable instead of dialing something.
 */
export const CONNECTOR_REDIS_URL = `redis://${CONNECTOR_REDIS_HOST}:1`

export function isConnectorRedisUrl(url: string): boolean {
  return url === CONNECTOR_REDIS_URL
}
