import { and, desc, eq, gte, ilike, inArray, isNotNull, lt, or, type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import {
  type ActivityDetail,
  type ActivityOutcome,
  type ActivitySource,
  organizationActivity,
} from '../db/schemas/activity/schema'
import type { NewOrganizationActivity } from '../db/schemas/activity/types'
import { mcpAuditEvent } from '../db/schemas/mcp-policy/schema'
import { redisConnection } from '../db/schemas/redis-connection/schema'
import { type BackgroundFence, ownsBackgroundWorkSql } from './background-lease'

/** One line of the activity log, from either table. */
export interface ActivityEntry {
  id: string
  createdAt: Date
  source: ActivitySource | 'mcp' | 'service_account'
  actorId: string | null
  actorName: string | null
  /** The AI client a person used, for example "Claude". */
  clientName: string | null
  /** For `mcp` and `service_account` this is the name of the MCP tool. */
  action: string
  outcome: ActivityOutcome
  connectionId: string | null
  connectionName: string | null
  queueName: string | null
  targetId: string | null
  targetName: string | null
  count: number | null
  detail: ActivityDetail | null
}

export interface ActivityFilter {
  since: Date
  /** Exclusive. */
  until?: Date
  /** Continue after this entry. */
  before?: string
  person?: string
  /** Part of a connection, queue or item name. */
  target?: string
  source?: ActivityEntry['source']
  /** Starts of action names, for example `queue.`, and the MCP tools that belong to them. */
  category?: { prefixes: readonly string[]; mcpTools: string[] }
}

/**
 * The smallest UUIDv7 of a moment. Ids carry their time, so one index on
 * (organization, id) answers paging, date ranges and expiry.
 */
export function firstActivityId(at: Date): string {
  const hex = Math.max(0, at.getTime()).toString(16).padStart(12, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-000000000000`
}

/** Names copied from other tables by the database. Those the API passes are bounded there. */
const MAX_NAME_LENGTH = 200

function contains(value: string): string {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`
}

async function listStored(
  organizationId: string,
  filter: ActivityFilter,
  limit: number
): Promise<ActivityEntry[]> {
  const t = organizationActivity
  const { source } = filter
  if (source === 'mcp' || source === 'service_account') return []
  const target = filter.target && contains(filter.target)
  const db = await getDb()
  const rows = await db
    .select()
    .from(t)
    .where(
      and(
        eq(t.organizationId, organizationId),
        gte(t.id, firstActivityId(filter.since)),
        filter.until && lt(t.id, firstActivityId(filter.until)),
        filter.before ? lt(t.id, filter.before) : undefined,
        source && eq(t.source, source),
        filter.person ? ilike(t.actorName, contains(filter.person)) : undefined,
        filter.category &&
          or(...filter.category.prefixes.map((prefix) => sql`starts_with(${t.action}, ${prefix})`)),
        target
          ? or(
              ilike(t.connectionName, target),
              ilike(t.queueName, target),
              ilike(t.targetName, target),
              ilike(t.targetId, target)
            )
          : undefined
      )
    )
    .orderBy(desc(t.id))
    .limit(limit)
  return rows.map(({ organizationId: _, ...row }) => ({ ...row, clientName: null }))
}

async function listMcp(
  organizationId: string,
  filter: ActivityFilter,
  limit: number
): Promise<ActivityEntry[]> {
  const t = mcpAuditEvent
  const { source, category } = filter
  if (source && source !== 'mcp' && source !== 'service_account') return []
  if (category && category.mcpTools.length === 0) return []
  const target = filter.target && contains(filter.target)
  const person = filter.person && contains(filter.person)
  const db = await getDb()
  const rows = await db
    .select()
    .from(t)
    .where(
      and(
        eq(t.organizationId, organizationId),
        // Marks changes, and matches the partial index.
        isNotNull(t.actorName),
        gte(t.id, firstActivityId(filter.since)),
        filter.until && lt(t.id, firstActivityId(filter.until)),
        filter.before ? lt(t.id, filter.before) : undefined,
        source && eq(t.principalType, source === 'mcp' ? 'delegated_user' : 'service_account'),
        person ? or(ilike(t.actorName, person), ilike(t.clientName, person)) : undefined,
        category && inArray(t.toolName, category.mcpTools),
        target
          ? or(
              ilike(t.connectionName, target),
              ilike(t.queueName, target),
              ilike(t.targetId, target)
            )
          : undefined
      )
    )
    .orderBy(desc(t.id))
    .limit(limit)
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    source: row.principalType === 'service_account' ? 'service_account' : 'mcp',
    actorId: row.principalId,
    actorName: row.actorName || null,
    clientName: row.principalType === 'service_account' ? null : row.clientName,
    action: row.toolName,
    outcome: !row.granted ? 'refused' : row.responseClass === 'tool_error' ? 'failed' : 'success',
    connectionId: row.connectionId,
    connectionName: row.connectionName,
    queueName: row.queueName,
    targetId: row.targetId,
    targetName: null,
    count: null,
    detail: null,
  }))
}

export const activityRepository = {
  /** Writes many entries, of any organizations, in one statement. */
  async record(entries: NewOrganizationActivity[]): Promise<void> {
    if (entries.length === 0) return
    const db = await getDb()
    await db
      .insert(organizationActivity)
      .values(
        entries.map((entry) => ({
          ...entry,
          // Named inside the insert when the caller had only an id. Scoped to the organization:
          // a refused request can carry any id.
          connectionName:
            entry.connectionName ??
            (entry.connectionId
              ? sql<string>`(SELECT left(${redisConnection.name}, ${MAX_NAME_LENGTH}) FROM ${redisConnection} WHERE ${redisConnection.id}::text = ${entry.connectionId} AND ${redisConnection.organizationId} = ${entry.organizationId})`
              : null),
        }))
      )
      // A repeated write whose first attempt did arrive.
      .onConflictDoNothing()
  },

  /** Adds each count to the entry with that id, or creates it. One row, however many actions. */
  async addToCounts(
    entries: Array<NewOrganizationActivity & { id: string; count: number }>
  ): Promise<void> {
    if (entries.length === 0) return
    const db = await getDb()
    await db
      .insert(organizationActivity)
      .values(entries)
      .onConflictDoUpdate({
        target: organizationActivity.id,
        set: { count: sql`${organizationActivity.count} + excluded.count` },
      })
  },

  /** Newest first, both tables merged. Always scoped to one organization. */
  async list(
    organizationId: string,
    filter: ActivityFilter,
    limit: number
  ): Promise<ActivityEntry[]> {
    const [stored, mcp] = await Promise.all([
      listStored(organizationId, filter, limit),
      listMcp(organizationId, filter, limit),
    ])
    // Both are sorted, so the newest `limit` of the two are the newest overall.
    return [...stored, ...mcp].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, limit)
  },

  /** Deletes at most `limit` entries older than the cutoff, and none once the lease is gone. */
  async deleteOlderThan(
    cutoff: Date,
    limit: number,
    fence?: BackgroundFence | null
  ): Promise<number> {
    const db = await getDb()
    const t = organizationActivity
    const expired: SQL = sql`(SELECT ${t.id} FROM ${t} WHERE ${t.id} < ${firstActivityId(cutoff)} ORDER BY ${t.id} LIMIT ${limit})`
    const deleted = await db
      .delete(t)
      .where(and(sql`${t.id} IN ${expired}`, ownsBackgroundWorkSql(fence)))
      .returning({ id: t.id })
    return deleted.length
  },
}
