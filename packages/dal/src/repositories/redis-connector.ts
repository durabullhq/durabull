import { CONNECTOR_REDIS_URL, isConnectorRedisUrl } from '@durabull/utils/connector-url'
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { shouldUseEnvConnections } from '../db/env-redis-connections'
import { decryptRedisUrl } from '../db/redis-url-encryption'
import { billingResourceSuspension } from '../db/schemas/billing/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import type { RedisConnection } from '../db/schemas/redis-connection/types'
import { connectorInstance, redisConnector } from '../db/schemas/redis-connector/schema'
import type { RedisConnector } from '../db/schemas/redis-connector/types'
import { redisConnectionRepository } from './redis-connection'

export interface ConnectorAccess {
  connectionId: string
  organizationId: string
  tokenHash: string
  enabled: boolean
  suspended: boolean
}

const INSTANCE_TTL = sql`interval '90 seconds'`

const accessColumns = {
  connectionId: redisConnector.connectionId,
  organizationId: redisConnection.organizationId,
  tokenHash: redisConnector.tokenHash,
  url: redisConnection.url,
  enabled: redisConnection.enabled,
  suspended: sql<boolean>`EXISTS (
    SELECT 1 FROM ${billingResourceSuspension}
    WHERE ${billingResourceSuspension.resourceKind} = 'connection'
      AND ${billingResourceSuspension.resourceId} = ${redisConnection.id}::text
  )`,
}

/** Tokens and running instances of the private-network connector (docs/adr/0003). */
export const redisConnectorRepository = {
  /**
   * Creates the connection and its token hash together. `buildTokenHash` gets the new id, because
   * the token contains it.
   */
  async create(
    data: Pick<RedisConnection, 'name' | 'environment' | 'prefix' | 'isDefault' | 'organizationId'>,
    buildTokenHash: (connectionId: string) => string
  ): Promise<RedisConnection> {
    const connection = await redisConnectionRepository.create({ ...data, url: CONNECTOR_REDIS_URL })
    try {
      const db = await getDb()
      await db.insert(redisConnector).values({
        connectionId: connection.id,
        tokenHash: buildTokenHash(connection.id),
        tokenCreatedAt: sql`now()`,
      })
      return connection
    } catch (error) {
      // Nobody has seen this connection yet; without a token row it could never come online.
      await redisConnectionRepository
        .deleteIfNoAlertRules(connection.id, data.organizationId)
        .catch(() => {})
      throw error
    }
  },

  /** State of one connector, scoped to its organization. */
  async find(connectionId: string, organizationId: string): Promise<RedisConnector | null> {
    const db = await getDb()
    const [row] = await db
      .select({ connector: redisConnector })
      .from(redisConnector)
      .innerJoin(redisConnection, eq(redisConnection.id, redisConnector.connectionId))
      .where(
        and(
          eq(redisConnector.connectionId, connectionId),
          eq(redisConnection.organizationId, organizationId)
        )
      )
      .limit(1)
    return row?.connector ?? null
  },

  /** Replaces the token, or with null revokes it. The caller has checked the organization. */
  async setTokenHash(connectionId: string, tokenHash: string | null): Promise<void> {
    const db = await getDb()
    const values = { tokenHash, tokenCreatedAt: tokenHash ? sql`now()` : null }
    await db
      .insert(redisConnector)
      .values({ connectionId, ...values })
      .onConflictDoUpdate({
        target: redisConnector.connectionId,
        set: { ...values, updatedAt: sql`now()` },
      })
  },

  /**
   * What decides whether a connector may be connected. Not scoped to an organization: the caller
   * holds a token for exactly this connection and compares its hash.
   */
  async findAccess(connectionIds: string[]): Promise<ConnectorAccess[]> {
    if (connectionIds.length === 0 || shouldUseEnvConnections()) return []
    const db = await getDb()
    const rows = await db
      .select(accessColumns)
      .from(redisConnector)
      .innerJoin(redisConnection, eq(redisConnection.id, redisConnector.connectionId))
      .where(
        and(
          inArray(redisConnector.connectionId, connectionIds),
          isNotNull(redisConnector.tokenHash)
        )
      )
    return rows.flatMap(({ url, tokenHash, ...access }) =>
      // An older release may have pointed the connection at a real address meanwhile.
      tokenHash && isConnectorRedisUrl(decryptRedisUrl(url)) ? [{ ...access, tokenHash }] : []
    )
  },

  async markSeen(connectionIds: string[], connectorVersion?: string): Promise<void> {
    if (connectionIds.length === 0) return
    const db = await getDb()
    await db
      .update(redisConnector)
      .set({ lastSeenAt: sql`now()`, ...(connectorVersion ? { connectorVersion } : {}) })
      .where(inArray(redisConnector.connectionId, connectionIds))
  },

  /** Registers or renews this process and forgets ones that ended without saying so. */
  async heartbeat(instanceId: string): Promise<void> {
    const db = await getDb()
    await db
      .insert(connectorInstance)
      .values({ id: instanceId })
      .onConflictDoUpdate({ target: connectorInstance.id, set: { seenAt: sql`now()` } })
    await db
      .delete(connectorInstance)
      .where(sql`${connectorInstance.seenAt} < now() - ${INSTANCE_TTL}`)
  },

  /** Every live instance, this one included. Bounded: a table of running processes. */
  async listInstances(): Promise<Array<{ id: string; revision: number }>> {
    const db = await getDb()
    return db
      .select({ id: connectorInstance.id, revision: connectorInstance.revision })
      .from(connectorInstance)
      .where(sql`${connectorInstance.seenAt} >= now() - ${INSTANCE_TTL}`)
      .limit(16)
  },

  /** Tells the other instances to check their connectors again. */
  async announceChange(instanceId: string): Promise<void> {
    const db = await getDb()
    await db
      .update(connectorInstance)
      .set({ revision: sql`${connectorInstance.revision} + 1` })
      .where(ne(connectorInstance.id, instanceId))
  },

  async removeInstance(instanceId: string): Promise<void> {
    const db = await getDb()
    await db.delete(connectorInstance).where(eq(connectorInstance.id, instanceId))
  },
}
