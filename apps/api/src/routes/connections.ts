import {
  alertCheckCursorRepository,
  NO_OUTAGE,
  redisConnectionRepository,
  redisDiscoveredQueueRepository,
  shouldUseEnvConnections,
} from '@durabull/dal'
import { env } from '@durabull/env'
import { isConnectorRedisUrl } from '@durabull/utils/connector-url'
import { isDemoRedisUrl } from '@durabull/utils/demo-account'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { changedFields, describeActivity } from '../activity/middleware'
import {
  assertCapacity,
  isResourceSuspended,
  rebalanceCapacity,
  suspendedResourceIds,
} from '../billing/entitlements'
import { historySource } from '../lib/alert-history'
import { describeOutage } from '../lib/connection-outage-state'
import { resetQueueDiscoveryState } from '../lib/queue-discovery'
import {
  assertCanDial,
  buildDialOptions,
  closeRedisConnection,
  createClientForAddress,
  findRefusedAddress,
  forgetRedisFailures,
  getRedis,
  RedisUnavailableError,
} from '../lib/redis'
import { InternalRedisAddressError } from '../lib/redis-target'
import { validateRedisUrlForEnvironment } from '../lib/url-validation'
import { requireOrganization } from '../middleware/auth'
import { canConfigure, canOperate, isOrgAdmin, requireOrgAdmin } from '../middleware/org-role'
import { connectionTestRateLimiter } from '../middleware/rate-limit'

/** Marks a private connection. Direct ones have no `kind`. */
function connectionKind(url: string): { kind?: 'connector' } {
  return isConnectorRedisUrl(url) ? { kind: 'connector' } : {}
}

const CONNECTION_TEST_TIMEOUT_MS = 15_000
const connectionPrefixSchema = z.string().trim().min(1)

/** Connects with a client of its own, and resolves with the milliseconds until Redis answered. */
async function dialOnce(url: string, options: { allowSelfSignedCerts?: boolean }): Promise<number> {
  const startTime = Date.now()
  let redis: Redis | null = null
  // A host that accepts the connection but never answers would otherwise hold this forever.
  const deadline = setTimeout(() => redis?.disconnect(), CONNECTION_TEST_TIMEOUT_MS)
  try {
    // A socket whose DNS lookup fails is never freed under Bun, so fail before creating one.
    await assertCanDial(url)
    redis = createClientForAddress(url, {
      connectTimeout: 5000,
      maxRetriesPerRequest: 1,
      ...buildDialOptions(options),
    })
    // connect() rejects with the same error, which the caller answers.
    redis.on('error', () => {})
    await redis.connect()
    await redis.ping()
    return Date.now() - startTime
  } finally {
    clearTimeout(deadline)
    // Not QUIT: a Redis that stops answering now would hold the request.
    redis?.disconnect()
  }
}

async function pingThroughConnector(conn: { id: string; url: string; name: string }) {
  const startTime = Date.now()
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      getRedis(conn.id, conn.url, conn.name).then((redis) => redis.ping()),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error('Redis did not answer through the connector.')),
          CONNECTION_TEST_TIMEOUT_MS
        )
      }),
    ])
    return Date.now() - startTime
  } finally {
    clearTimeout(deadline)
  }
}

/** Sanitized in production, to avoid information leakage. */
function describeDialError(error: unknown): string {
  if (error instanceof InternalRedisAddressError) return error.message
  if (error instanceof RedisUnavailableError && error.publicMessage) return error.publicMessage
  if (env.NODE_ENV === 'production') {
    return 'Connection failed. Please verify your Redis URL and credentials.'
  }
  return error instanceof Error ? error.message : 'Connection failed'
}

const URL_VIEW_WINDOW_MS = 10 * 60 * 1000
const MAX_TRACKED_URL_VIEWS = 1_000
const urlViews = new Map<string, number>()

/** The page asks again on every focus. One entry per person, connection and 10 minutes is enough. */
function isFirstUrlView(userId: string | undefined, connectionId: string): boolean {
  const key = `${userId}:${connectionId}`
  const now = Date.now()
  if ((urlViews.get(key) ?? 0) > now) return false
  if (urlViews.size >= MAX_TRACKED_URL_VIEWS) urlViews.clear()
  urlViews.set(key, now + URL_VIEW_WINDOW_MS)
  return true
}

const adminOnly = requireOrgAdmin(
  'Only organization owners and admins can manage Redis connections. Ask one of them to make this change.'
)

/** Comes before the role check: with connections set by the environment, nobody can edit them here. */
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

const app = new Hono()
  // Apply organization middleware to all routes
  .use('*', requireOrganization)

  // List all available Redis connections for the organization
  .get('/', async (c) => {
    const organizationId = c.get('organizationId')!
    const [dbConnections, suspended, canManage, mayOperate] = await Promise.all([
      redisConnectionRepository.findAll(organizationId),
      suspendedResourceIds(organizationId, 'connection'),
      canConfigure(c),
      canOperate(c),
    ])

    // Map database connections to API response format
    const connections = dbConnections.map((conn) => ({
      id: conn.id,
      name: conn.name,
      isDefault: conn.isDefault,
      environment: conn.environment,
      prefix: conn.prefix,
      allowSelfSignedCerts: conn.allowSelfSignedCerts,
      enabled: conn.enabled,
      ...connectionKind(conn.url),
      // Paused by the plan's connection limit; reversible from Settings → Billing.
      suspended: suspended.has(conn.id),
      // Its Redis is gone: about to be suspended, or suspended, until somebody reconnects it.
      unreachable: describeOutage(conn),
    }))

    // Travels with the list so the UI knows what to offer as soon as it can show anything.
    return c.json({ connections, canManage, canOperate: mayOperate })
  })

  // Get a single connection by ID (includes sensitive URL for org admins/owners only)
  .get('/:id', async (c) => {
    const { id } = c.req.param()
    const organizationId = c.get('organizationId')!

    const conn = await redisConnectionRepository.findById(id, organizationId)
    if (!conn) {
      return c.json({ error: 'Connection not found' }, 404)
    }

    // Only its connector knows the address of a private one, and a demo account has none to show.
    const canViewSecret =
      !isConnectorRedisUrl(conn.url) && !isDemoRedisUrl(conn.url) && (await isOrgAdmin(c))
    const suspended = await isResourceSuspended('connection', conn.id)
    // Last, so nothing can fail between counting the view and showing the URL. HEAD shows nothing.
    if (canViewSecret && c.req.method !== 'HEAD' && isFirstUrlView(c.get('user')?.id, conn.id)) {
      describeActivity(c, {
        action: 'connection.url_viewed',
        connectionId: conn.id,
        connectionName: conn.name,
      })
    }

    return c.json({
      connection: {
        id: conn.id,
        name: conn.name,
        url: canViewSecret ? conn.url : null,
        ...connectionKind(conn.url),
        isDefault: conn.isDefault,
        environment: conn.environment,
        prefix: conn.prefix,
        allowSelfSignedCerts: conn.allowSelfSignedCerts,
        enabled: conn.enabled,
        suspended,
        unreachable: describeOutage(conn),
        createdAt: conn.createdAt.toISOString(),
        updatedAt: conn.updatedAt.toISOString(),
      },
    })
  })

  // Create a new connection for the organization
  .post(
    '/',
    rejectEnvConnections,
    adminOnly,
    zValidator(
      'json',
      z.object({
        name: z.string().min(1).max(100),
        url: z.string().min(1),
        environment: z.enum(['development', 'staging', 'production']).optional(),
        isDefault: z.boolean().optional(),
        prefix: connectionPrefixSchema.default('bull'),
        allowSelfSignedCerts: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
    ),
    async (c) => {
      const body = c.req.valid('json')
      const organizationId = c.get('organizationId')!

      // Validate Redis URL to prevent SSRF attacks
      const validation = validateRedisUrlForEnvironment(body.url)
      if (!validation.valid) {
        return c.json({ error: validation.error ?? 'Invalid Redis URL' }, 400)
      }
      const refused = await findRefusedAddress(body.url)
      if (refused) return c.json({ error: refused.message, code: refused.problem }, 400)

      // Enabled connections are the plan's capacity boundary. The database
      // trigger re-checks atomically, so concurrent creates cannot overshoot.
      if (body.enabled !== false) await assertCapacity(organizationId, 'connections.enabled')

      // Connection names are unique within an organization's environment.
      const environment = body.environment ?? 'development'
      const existsByName = await redisConnectionRepository.existsByNameInEnvironment(
        body.name,
        organizationId,
        environment
      )
      if (existsByName) {
        return c.json(
          { error: 'A connection with this name already exists in this environment' },
          400
        )
      }

      // If this is set as default, we need to clear other defaults first
      if (body.isDefault) {
        const currentDefault = await redisConnectionRepository.findDefault(organizationId)
        if (currentDefault) {
          await redisConnectionRepository.update(currentDefault.id, organizationId, {
            isDefault: false,
          })
        }
      }

      const conn = await redisConnectionRepository.create({
        name: body.name,
        url: body.url,
        environment,
        isDefault: body.isDefault ?? false,
        prefix: body.prefix,
        allowSelfSignedCerts: body.allowSelfSignedCerts ?? false,
        enabled: body.enabled ?? true,
        organizationId,
      })
      describeActivity(c, { connectionId: conn.id, connectionName: conn.name })

      return c.json(
        {
          connection: {
            id: conn.id,
            name: conn.name,
            isDefault: conn.isDefault,
            environment: conn.environment,
            prefix: conn.prefix,
            allowSelfSignedCerts: conn.allowSelfSignedCerts,
            enabled: conn.enabled,
          },
        },
        201
      )
    }
  )

  // Update an existing connection
  .patch(
    '/:id',
    rejectEnvConnections,
    adminOnly,
    zValidator(
      'json',
      z.object({
        name: z.string().min(1).max(100).optional(),
        url: z.string().min(1).optional(),
        environment: z.enum(['development', 'staging', 'production']).optional(),
        isDefault: z.boolean().optional(),
        prefix: connectionPrefixSchema.optional(),
        allowSelfSignedCerts: z.boolean().optional(),
        enabled: z.boolean().optional(),
      })
    ),
    async (c) => {
      const { id } = c.req.param()
      const body = c.req.valid('json')
      const organizationId = c.get('organizationId')!

      const existing = await redisConnectionRepository.findById(id, organizationId)
      if (!existing) {
        return c.json({ error: 'Connection not found' }, 404)
      }
      describeActivity(c, {
        connectionId: id,
        connectionName: existing.name,
        targetName: body.name !== undefined && body.name !== existing.name ? body.name : null,
        detail: { changed: changedFields(body, existing) },
      })
      if (body.enabled === true && !existing.enabled) {
        await assertCapacity(organizationId, 'connections.enabled')
      }

      // Only the connector knows this address; there is nothing here to change.
      if (body.url !== undefined && isConnectorRedisUrl(existing.url)) {
        return c.json(
          { error: 'The Redis address of a private connection is set in its connector.' },
          400
        )
      }

      // Validate Redis URL if being updated
      if (body.url) {
        const validation = validateRedisUrlForEnvironment(body.url)
        if (!validation.valid) {
          return c.json({ error: validation.error ?? 'Invalid Redis URL' }, 400)
        }
        // The form sends the address with every change, and a rename must not fail because of it.
        const refused = body.url === existing.url ? null : await findRefusedAddress(body.url)
        if (refused) return c.json({ error: refused.message, code: refused.problem }, 400)
      }

      // Validate the resulting name/environment pair, including environment-only changes.
      const name = body.name ?? existing.name
      const environment = body.environment ?? existing.environment ?? 'development'
      if (name !== existing.name || environment !== (existing.environment ?? 'development')) {
        const existsByName = await redisConnectionRepository.existsByNameInEnvironment(
          name,
          organizationId,
          environment
        )
        if (existsByName) {
          return c.json(
            { error: 'A connection with this name already exists in this environment' },
            400
          )
        }
      }

      // If setting as default, use the setDefault method
      if (body.isDefault === true) {
        await redisConnectionRepository.setDefault(id, organizationId)
      }

      const shouldClearDiscoveredQueues =
        (body.url !== undefined && body.url !== existing.url) ||
        (body.prefix !== undefined && body.prefix !== existing.prefix)

      // Update other fields
      const updateData: Parameters<typeof redisConnectionRepository.update>[2] = {}
      if (body.name !== undefined) updateData.name = body.name
      if (body.url !== undefined) updateData.url = body.url
      if (body.environment !== undefined) updateData.environment = body.environment
      if (body.isDefault === false) updateData.isDefault = false
      if (body.prefix !== undefined) updateData.prefix = body.prefix
      if (body.allowSelfSignedCerts !== undefined) {
        updateData.allowSelfSignedCerts = body.allowSelfSignedCerts
      }
      if (body.enabled !== undefined) updateData.enabled = body.enabled

      const newTarget =
        (body.url !== undefined && body.url !== existing.url) ||
        (body.allowSelfSignedCerts !== undefined &&
          body.allowSelfSignedCerts !== existing.allowSelfSignedCerts)
      const switched = body.enabled !== undefined && body.enabled !== existing.enabled
      // What was unreachable is not what will be polled from now on.
      if (newTarget || switched) Object.assign(updateData, NO_OUTAGE)

      const conn = await redisConnectionRepository.update(id, organizationId, updateData)
      if (!conn) {
        return c.json({ error: 'Failed to update connection' }, 500)
      }

      if (shouldClearDiscoveredQueues) {
        await redisDiscoveredQueueRepository.deleteByConnection(id)
        resetQueueDiscoveryState(id)
      }
      // The totals of another Redis or prefix would look like a sudden wave of jobs. With only a new
      // password it is the same data, and rules must not lose their window.
      if (historySource(conn) !== historySource(existing)) {
        await alertCheckCursorRepository.deleteByConnection(id)
      }
      if (newTarget || body.enabled === false) closeRedisConnection(id)
      // Disabling a connection frees room for one the plan had paused.
      if (existing.enabled && body.enabled === false) await rebalanceCapacity(organizationId)

      return c.json({
        connection: {
          id: conn.id,
          name: conn.name,
          isDefault: conn.isDefault,
          environment: conn.environment,
          prefix: conn.prefix,
          allowSelfSignedCerts: conn.allowSelfSignedCerts,
          enabled: conn.enabled,
          suspended: await isResourceSuspended('connection', conn.id),
          unreachable: describeOutage(conn),
        },
      })
    }
  )

  // Delete a connection
  .delete('/:id', rejectEnvConnections, adminOnly, async (c) => {
    const { id } = c.req.param()
    const organizationId = c.get('organizationId')!

    const existing = await redisConnectionRepository.findById(id, organizationId)
    if (!existing) {
      return c.json({ error: 'Connection not found' }, 404)
    }
    describeActivity(c, { connectionId: id, connectionName: existing.name })

    const deleteResult = await redisConnectionRepository.deleteIfNoAlertRules(id, organizationId)
    if (deleteResult === 'blocked') {
      return c.json(
        {
          error:
            'Delete this connection’s alert rules first and wait for their external incident cleanup to complete.',
          code: 'connection_has_alert_rules',
        },
        409
      )
    }
    if (deleteResult !== 'deleted') {
      return c.json({ error: 'Connection not found' }, 404)
    }
    closeRedisConnection(id)

    // If deleting the default connection, make the first remaining one default.
    if (existing.isDefault) {
      const [nextDefault] = await redisConnectionRepository.findAll(organizationId)
      if (nextDefault) await redisConnectionRepository.setDefault(nextDefault.id, organizationId)
    }
    await rebalanceCapacity(organizationId)

    return c.json({ success: true, deleted: id })
  })

  // Test a connection URL
  // Dials whatever host it is given, so it is limited to the people who can save
  // a connection, and rate limited to prevent SSRF scanning attacks
  .post(
    '/test',
    adminOnly,
    connectionTestRateLimiter,
    zValidator(
      'json',
      z.object({
        url: z.string().min(1),
        allowSelfSignedCerts: z.boolean().optional(),
      })
    ),
    async (c) => {
      const { url, allowSelfSignedCerts } = c.req.valid('json')

      // Validate URL to prevent SSRF attacks
      const validation = validateRedisUrlForEnvironment(url)
      if (!validation.valid) {
        return c.json(
          {
            success: false,
            message: validation.error ?? 'Invalid Redis URL',
          },
          400
        )
      }

      try {
        const latencyMs = await dialOnce(url, { allowSelfSignedCerts })
        return c.json({ success: true, message: 'Connection successful', latencyMs })
      } catch (error) {
        return c.json({ success: false, message: describeDialError(error) }, 400)
      }
    }
  )

  // Try a connection that was suspended as unreachable, or is about to be, and resume it if its
  // Redis answers. Nothing else does: suspended connections are not tried in the background.
  .post('/:id/reconnect', rejectEnvConnections, adminOnly, connectionTestRateLimiter, async (c) => {
    const { id } = c.req.param()
    const organizationId = c.get('organizationId')!
    const conn = await redisConnectionRepository.findById(id, organizationId)
    if (!conn) return c.json({ error: 'Connection not found' }, 404)
    describeActivity(c, { connectionId: id, connectionName: conn.name })
    if (!conn.enabled) {
      return c.json({ success: false, message: 'Enable this connection first.' }, 409)
    }
    if (await isResourceSuspended('connection', id)) {
      return c.json(
        { success: false, message: 'This connection is paused by your plan’s connection limit.' },
        409
      )
    }

    try {
      // Otherwise a private connection would only repeat its last failure.
      forgetRedisFailures(id)
      const latencyMs = await (isConnectorRedisUrl(conn.url)
        ? pingThroughConnector(conn)
        : dialOnce(conn.url, { allowSelfSignedCerts: conn.allowSelfSignedCerts }))
      const resumed = await redisConnectionRepository.update(id, organizationId, NO_OUTAGE)
      // Deleted while Redis was asked.
      if (!resumed) return c.json({ error: 'Connection not found' }, 404)
      return c.json({ success: true, message: 'Connection resumed', latencyMs })
    } catch (error) {
      return c.json({ success: false, message: describeDialError(error) }, 400)
    }
  })

export default app
