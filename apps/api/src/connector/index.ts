import { redisConnectorRepository } from '@durabull/dal'
import { env } from '@durabull/env'
import { isResourceSuspended } from '../billing/entitlements'
import { trustedClientIp } from '../middleware/rate-limit'
import { ConnectorGateway } from './gateway'
import { connectorHub } from './hub'

export { ConnectorGateway } from './gateway'

/** Without the switch there is no route, no socket, no timer and no UI. */
export function isConnectorEnabled(): boolean {
  return env.DURABULL_CONNECTOR_ENABLED === true
}

export async function startConnectorGateway(): Promise<ConnectorGateway | null> {
  if (!isConnectorEnabled()) return null
  const gateway = new ConnectorGateway({
    hub: connectorHub,
    repository: redisConnectorRepository,
    shared: Boolean(env.DATABASE_URL),
    clientAddress: (request) => trustedClientIp((name) => request.headers.get(name)),
    isSuspended: (connectionId) => isResourceSuspended('connection', connectionId),
  })
  await gateway.start()
  return gateway
}
