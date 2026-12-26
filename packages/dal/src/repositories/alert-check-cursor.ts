import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { alertCheckCursor } from '../db/schemas/alert-check-cursor/schema'
import type { AlertCheckCursor } from '../db/schemas/alert-check-cursor/types'

export interface QuietObservation {
  queueName: string
  lastCheckedAt: Date
  observationToken: string
  lastFailedCount: number
  lastCompletedCount: number
  /** What the next poll needs to look back over a rule's window. */
  history?: Record<string, unknown>
}

export const alertCheckCursorRepository = {
  async upsert(data: {
    connectionId: string
    queueName: string
    lastCheckedAt: Date
    lastFailedCount: number
    lastCompletedCount: number
    lastMetricsSnapshot?: unknown
    observationToken?: string
  }): Promise<AlertCheckCursor> {
    const db = await getDb()
    const observationToken = data.observationToken ?? randomUUID()

    const [updated] = await db
      .insert(alertCheckCursor)
      .values({
        connectionId: data.connectionId,
        queueName: data.queueName,
        lastCheckedAt: data.lastCheckedAt,
        lastObservationToken: observationToken,
        lastFailedCount: data.lastFailedCount,
        lastCompletedCount: data.lastCompletedCount,
        lastMetricsSnapshot: data.lastMetricsSnapshot,
      })
      .onConflictDoUpdate({
        target: [alertCheckCursor.connectionId, alertCheckCursor.queueName],
        // `excluded` is the row above. Repeating its values would send the snapshot twice.
        set: {
          lastCheckedAt: sql`excluded.last_checked_at`,
          lastObservationToken: sql`excluded.last_observation_token`,
          lastFailedCount: sql`excluded.last_failed_count`,
          lastCompletedCount: sql`excluded.last_completed_count`,
          lastMetricsSnapshot: sql`excluded.last_metrics_snapshot`,
          updatedAt: sql`excluded.updated_at`,
        },
        setWhere: sql`${alertCheckCursor.lastCheckedAt} < excluded.last_checked_at
          OR (
            ${alertCheckCursor.lastCheckedAt} = excluded.last_checked_at
            AND ${alertCheckCursor.lastObservationToken} <= excluded.last_observation_token
          )`,
      })
      .returning()

    if (updated) return updated

    const current = await this.findByConnectionQueue(data.connectionId, data.queueName)
    if (!current) throw new Error('Alert check cursor conflict could not be resolved.')
    return current
  },

  /**
   * Why the workers of this connection could not be counted the last time that was tried, unless
   * that was before `since`. The list of workers is the same for all queues of a connection.
   */
  async findWorkerListProblem(connectionId: string, since: Date): Promise<string | null> {
    const db = await getDb()
    const signals = sql`${alertCheckCursor.lastMetricsSnapshot}->'history'->'q'`
    const listedAt = sql`(${signals}->>'t')::float8`
    const [row] = await db
      .select({ problem: sql<string | null>`${signals}->>'p'` })
      .from(alertCheckCursor)
      .where(
        and(eq(alertCheckCursor.connectionId, connectionId), sql`${listedAt} >= ${since.getTime()}`)
      )
      .orderBy(sql`${listedAt} DESC`)
      .limit(1)
    return row?.problem ?? null
  },

  /**
   * Stores observations that no rule acts on, all in one statement. They need no snapshot apart
   * from their history, because an interrupted evaluation of them would have nothing to replay.
   */
  async recordQuiet(connectionId: string, observations: QuietObservation[]): Promise<void> {
    if (observations.length === 0) return
    const db = await getDb()
    const rows = observations.map((o) => [
      o.queueName,
      o.lastCheckedAt.toISOString(),
      o.observationToken,
      o.lastFailedCount,
      o.lastCompletedCount,
      o.history ? { history: o.history } : {},
    ])
    await db.execute(sql`
      INSERT INTO alert_check_cursor AS c (id, connection_id, queue_name, last_checked_at,
        last_observation_token, last_failed_count, last_completed_count, last_metrics_snapshot)
      SELECT gen_random_uuid(), ${connectionId}::uuid, r->>0, (r->>1)::timestamptz, r->>2,
        (r->>3)::int, (r->>4)::int, '{"kind":"queue","evaluationApplied":true}'::jsonb || (r->5)
      FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) AS r
      ON CONFLICT (connection_id, queue_name) DO UPDATE SET
        last_checked_at = excluded.last_checked_at,
        last_observation_token = excluded.last_observation_token,
        last_failed_count = excluded.last_failed_count,
        last_completed_count = excluded.last_completed_count,
        last_metrics_snapshot = excluded.last_metrics_snapshot,
        updated_at = excluded.updated_at
      WHERE (c.last_checked_at, c.last_observation_token)
        <= (excluded.last_checked_at, excluded.last_observation_token)
    `)
  },

  /**
   * Notes progress on the observation that `upsert` stored, without sending it again. False if
   * a newer observation has replaced it in the meantime.
   */
  async patchSnapshot(
    observation: {
      connectionId: string
      queueName: string
      lastCheckedAt: Date
      observationToken: string
    },
    patch: { evaluationApplied?: boolean; historyPersisted?: boolean }
  ): Promise<boolean> {
    const db = await getDb()
    const rows = await db
      .update(alertCheckCursor)
      .set({
        lastMetricsSnapshot: sql`${alertCheckCursor.lastMetricsSnapshot} || ${JSON.stringify(patch)}::jsonb`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(alertCheckCursor.connectionId, observation.connectionId),
          eq(alertCheckCursor.queueName, observation.queueName),
          eq(alertCheckCursor.lastCheckedAt, observation.lastCheckedAt),
          eq(alertCheckCursor.lastObservationToken, observation.observationToken)
        )
      )
      .returning({ id: alertCheckCursor.id })
    return rows.length > 0
  },

  async findByConnectionQueue(
    connectionId: string,
    queueName: string
  ): Promise<AlertCheckCursor | null> {
    const db = await getDb()
    const rows = await db
      .select()
      .from(alertCheckCursor)
      .where(
        and(
          eq(alertCheckCursor.connectionId, connectionId),
          eq(alertCheckCursor.queueName, queueName)
        )
      )
      .limit(1)

    return rows[0] ?? null
  },

  async findByConnection(connectionId: string): Promise<AlertCheckCursor[]> {
    const db = await getDb()
    return db.select().from(alertCheckCursor).where(eq(alertCheckCursor.connectionId, connectionId))
  },

  async deleteByConnection(connectionId: string): Promise<number> {
    const db = await getDb()
    const rows = await db
      .delete(alertCheckCursor)
      .where(eq(alertCheckCursor.connectionId, connectionId))
      .returning({ id: alertCheckCursor.id })

    return rows.length
  },
}
