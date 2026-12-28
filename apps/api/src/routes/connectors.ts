import {
  type RedisConnection,
  type RedisConnector,
  redisConnectionRepository,
  redisConnectorRepository,
  shouldUseEnvConnections,
} from '@durabull/dal'
import { SocketClose } from '@durabull/redis-connector/protocol'
import { isConnectorRedisUrl } from '@durabull/utils/connector-url'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { describeActivity } from '../activity/middleware'
import { assertCapacity, isResourceSuspended } from '../billing/entitlements'
import { isConnectorEnabled, isConnectorEnabledFor } from '../connector'
import { connectorHub } from '../connector/hub'
import { createConnectorSecret } from '../connector/token'
import { isSuspendedAsUnreachable, UNREACHABLE_MESSAGE } from '../lib/connection-outage-state'
import { getRedis, RedisUnavailableError } from '../lib/redis'
import { requireOrganization } from '../middleware/auth'
import { requireOrgAdmin } from '../middleware/org-role'
import { connectionTestRateLimiter, connectorChangeRateLimiter } from '../middleware/rate-limit'

/** A connector that was here this recently is probably only changing instances. */
const RECONNECTING_MS = 90_000
const CHECK_TIMEOUT_MS = 10_000

type ConnectorState = 'waiting' | 'online' | 'reconnecting' | 'offline' | 'revoked'

declare module 'hono' {
  interface ContextVariableMap {
    connectorConnection: RedisConnection
  }
}

/** Connector tokens give access to a Redis, so members cannot see or change them. */
const requireConnectorAdmin = requireOrgAdmin(
  'Only owners and admins can manage private connections.'
)

const rejectEnvConnections = createMiddleware(async (c, next) => {
  if (!shouldUseEnvConnections()) return next()
  return c.json(
    {
      error:
        'Connection management is disabled when DURABULL_ENV_CONNECTIONS=true. Configure connections via DURABULL_REDIS_URL_* environment variables.',
    },
    403
  )
})

const loadConnection = createMiddleware<{ Variables: { connectorConnection: RedisConnection } }>(
  async (c, next) => {
    const id = c.req.param('id') ?? ''
    const connection = z.string().uuid().safeParse(id).success
      ? await redisConnectionRepository.findById(id, c.get('organizationId')!)
      : null
    if (!connection || !isConnectorRedisUrl(connection.url)) {
      return c.json({ error: 'Connection not found' }, 404)
    }
    c.set('connectorConnection', connection)
    describeActivity(c, { connectionId: connection.id, connectionName: connection.name })
    return next()
  }
)

function stateOf(connectionId: string, connector: RedisConnector | null): ConnectorState {
  if (!connector?.tokenHash) return 'revoked'
  if (connectorHub.isOnline(connectionId)) return 'online'
  if (!connector.lastSeenAt) return 'waiting'
  return Date.now() - connector.lastSeenAt.getTime() < RECONNECTING_MS ? 'reconnecting' : 'offline'
}

const app = new Hono()
  .use('*', async (c, next) => {
    // The same answer as for any address that does not exist.
    if (!isConnectorEnabled()) return c.notFound()
    return next()
  })
  .use('*', requireOrganization)
  .use('*', async (c, next) =>
    isConnectorEnabledFor(c.get('organizationId')) ? next() : c.notFound()
  )

  // Create a connection that is reached through the connector. The token is only shown here.
  .post(
    '/',
    requireConnectorAdmin,
    rejectEnvConnections,
    connectorChangeRateLimiter,
    zValidator(
      'json',
      z.object({
        name: z.string().trim().min(1).max(100),
        environment: z.enum(['development', 'staging', 'production']).default('development'),
        prefix: z.string().trim().min(1).max(200).default('bull'),
        isDefault: z.boolean().default(false),
      })
    ),
    async (c) => {
      const body = c.req.valid('json')
      const organizationId = c.get('organizationId')!
      await assertCapacity(organizationId, 'connections.enabled')
      if (
        await redisConnectionRepository.existsByNameInEnvironment(
          body.name,
          organizationId,
          body.environment
        )
      ) {
        return c.json(
          { error: 'A connection with this name already exists in this environment' },
          400
        )
      }

      const secret = createConnectorSecret()
      const connection = await redisConnectorRepository.create(
        { ...body, isDefault: false, organizationId },
        () => secret.hash
      )
      if (body.isDefault) await redisConnectionRepository.setDefault(connection.id, organizationId)
      describeActivity(c, { connectionId: connection.id, connectionName: connection.name })
      c.header('Cache-Control', 'no-store')
      return c.json(
        {
          connection: {
            id: connection.id,
            name: connection.name,
            environment: connection.environment,
            prefix: connection.prefix,
            isDefault: body.isDefault,
          },
          token: secret.token(connection.id),
        },
        201
      )
    }
  )

  // Every member may see whether the connector is there; that explains an unavailable dashboard.
  .get('/:id', loadConnection, async (c) => {
    const connection = c.get('connectorConnection')
    const connector = await redisConnectorRepository.find(connection.id, connection.organizationId)
    return c.json({
      connector: {
        connectionId: connection.id,
        state: stateOf(connection.id, connector),
        enabled: connection.enabled,
        suspended: await isResourceSuspended('connection', connection.id),
        lastSeenAt: connector?.lastSeenAt?.toISOString() ?? null,
        version: connector?.connectorVersion ?? null,
        tokenCreatedAt: connector?.tokenCreatedAt?.toISOString() ?? null,
      },
    })
  })

  // Ask Redis for a sign of life through the connector.
  .post('/:id/check', connectionTestRateLimiter, loadConnection, async (c) => {
    const connection = c.get('connectorConnection')
    if (isSuspendedAsUnreachable(connection)) {
      return c.json({ ok: false, code: 'connection_unreachable', message: UNREACHABLE_MESSAGE })
    }
    if (!connection.enabled || (await isResourceSuspended('connection', connection.id))) {
      return c.json({ ok: false, code: 'connection_disabled', message: 'This connection is off.' })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const startedAt = Date.now()
      await Promise.race([
        getRedis(connection.id, connection.url, connection.name).then((redis) => redis.ping()),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS)
        }),
      ])
      return c.json({ ok: true, latencyMs: Date.now() - startedAt })
    } catch (error) {
      const known = error instanceof RedisUnavailableError && error.problem ? error : null
      return c.json({
        ok: false,
        code: known?.problem ?? 'connector_redis_unreachable',
        message: known?.publicMessage ?? 'Redis did not answer through the connector.',
      })
    } finally {
      clearTimeout(timer)
    }
  })

  // Replace the token. The old one stops working and its connectors are disconnected at once.
  .post(
    '/:id/rotate',
    requireConnectorAdmin,
    rejectEnvConnections,
    connectorChangeRateLimiter,
    loadConnection,
    async (c) => {
      const { id } = c.get('connectorConnection')
      const secret = createConnectorSecret()
      await redisConnectorRepository.setTokenHash(id, secret.hash)
      connectorHub.revoke(id, SocketClose.TokenRevoked)
      c.header('Cache-Control', 'no-store')
      return c.json({ token: secret.token(id) })
    }
  )

  // Without a token nothing can connect until a new one is created.
  .post(
    '/:id/revoke',
    requireConnectorAdmin,
    rejectEnvConnections,
    connectorChangeRateLimiter,
    loadConnection,
    async (c) => {
      const { id } = c.get('connectorConnection')
      await redisConnectorRepository.setTokenHash(id, null)
      connectorHub.revoke(id, SocketClose.TokenRevoked)
      return c.json({ success: true })
    }
  )

export default app
