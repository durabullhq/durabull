import { getDb, user } from '@durabull/dal'
import { isDemoAccountId } from '@durabull/utils/demo-account'
import { and, eq, isNull, lt, or } from 'drizzle-orm'
import { isAuthlessMode } from './authless'

/** Only the date is shown, so opening the app again within minutes does not write it again. */
export const LAST_SIGN_IN_WRITE_INTERVAL_MS = 5 * 60 * 1000

/** Records that a signed-in user opened the app, unless that was recorded a few minutes ago. */
export async function touchUserLastSignIn(
  userId: string | undefined,
  now = new Date()
): Promise<void> {
  if (!userId || isAuthlessMode() || isDemoAccountId(userId)) return

  const writtenBefore = new Date(now.getTime() - LAST_SIGN_IN_WRITE_INTERVAL_MS)

  try {
    const db = await getDb()
    await db
      .update(user)
      .set({ lastSignInAt: now })
      .where(
        and(
          eq(user.id, userId),
          or(isNull(user.lastSignInAt), lt(user.lastSignInAt, writtenBefore))
        )
      )
  } catch (error) {
    console.error('[app/config] Failed to update last_sign_in_at:', error)
  }
}
