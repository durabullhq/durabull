import { type SQL, sql } from 'drizzle-orm'
import { getDb } from '../db/client'
import { backgroundLease } from '../db/schemas/background-lease/schema'

const LEASE_NAME = 'jobs'

/** Proof of ownership that a statement checks against the lease row. */
export interface BackgroundFence {
  epoch: number
}

/**
 * Condition for claiming statements: true only while the lease of `fence` is the current one.
 * Checking it in the statement itself closes the gap that a check in the process leaves, where
 * it is paused after the check and another owner takes over before the statement arrives.
 * Without a fence (no lease in use, or a person asked for the work) it is always true.
 */
export function ownsBackgroundWorkSql(fence: BackgroundFence | null | undefined): SQL {
  if (!fence) return sql`TRUE`
  return sql`EXISTS (
    SELECT 1 FROM ${backgroundLease}
    WHERE ${backgroundLease.name} = ${LEASE_NAME}
      AND ${backgroundLease.epoch} = ${fence.epoch}
      AND ${backgroundLease.expiresAt} > clock_timestamp()
  )`
}

/** All times are the database's, so the clocks of the processes never have to agree. */
export const backgroundLeaseRepository = {
  /** Takes a free or expired lease and returns its new epoch, or null while another holds it. */
  async acquire(holder: string, ttlMs: number): Promise<number | null> {
    const db = await getDb()
    const [lease] = await db
      .insert(backgroundLease)
      .values({ name: LEASE_NAME, holder, epoch: 1, expiresAt: expiry(ttlMs) })
      .onConflictDoUpdate({
        target: backgroundLease.name,
        set: {
          holder,
          epoch: sql`${backgroundLease.epoch} + 1`,
          expiresAt: expiry(ttlMs),
          updatedAt: sql`now()`,
        },
        // A holder whose own request timed out may not know that it succeeded.
        setWhere: sql`${backgroundLease.expiresAt} <= clock_timestamp() OR ${backgroundLease.holder} = ${holder}`,
      })
      .returning({ epoch: backgroundLease.epoch })
    return lease?.epoch ?? null
  },

  /** False once the lease has expired or belongs to somebody else. */
  async renew(holder: string, epoch: number, ttlMs: number): Promise<boolean> {
    const db = await getDb()
    const rows = await db
      .update(backgroundLease)
      .set({ expiresAt: expiry(ttlMs), updatedAt: sql`now()` })
      .where(sql`${owned(holder, epoch)} AND ${backgroundLease.expiresAt} > clock_timestamp()`)
      .returning({ epoch: backgroundLease.epoch })
    return rows.length > 0
  },

  /** Lets the next process take over at once. The row stays, because its epoch must only grow. */
  async release(holder: string, epoch: number): Promise<void> {
    const db = await getDb()
    await db
      .update(backgroundLease)
      .set({ expiresAt: sql`clock_timestamp()`, updatedAt: sql`now()` })
      .where(owned(holder, epoch))
  },
}

function expiry(ttlMs: number): SQL {
  return sql`clock_timestamp() + ${ttlMs}::double precision * interval '1 millisecond'`
}

function owned(holder: string, epoch: number): SQL {
  return sql`${backgroundLease.name} = ${LEASE_NAME} AND ${backgroundLease.holder} = ${holder} AND ${backgroundLease.epoch} = ${epoch}`
}
