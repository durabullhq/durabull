import { type RedisConnection, shouldUseEnvConnections } from '@durabull/dal'
import { env } from '@durabull/env'

const DAY_MS = 24 * 60 * 60_000
const DEFAULT_SUSPEND_AFTER_DAYS = 7

/** Days between the email and the suspension. 0 turns both off. */
export function suspendAfterDays(): number {
  // Connections from the environment are the operator's own and cannot be changed here.
  if (shouldUseEnvConnections()) return 0
  return (
    env.DURABULL_CONNECTION_SUSPEND_AFTER_DAYS ??
    (env.DURABULL_CLOUD ? DEFAULT_SUSPEND_AFTER_DAYS : 0)
  )
}

type OutageColumns = Pick<
  RedisConnection,
  'unreachableSince' | 'unreachableWarnedAt' | 'unreachableSuspendedAt'
>

/** Shown wherever a suspended connection is refused. */
export const UNREACHABLE_MESSAGE =
  'This connection is suspended because its Redis could not be reached for several days. An owner or admin can reconnect it in Settings → Connections.'

/** Suspended because its Redis was gone for too long. The plan's own pause is a different thing. */
export function isSuspendedAsUnreachable(connection: OutageColumns): boolean {
  return Boolean(connection.unreachableSuspendedAt)
}

/** For the API: null unless people were told that the connection is down, or it is suspended. */
export function describeOutage(connection: OutageColumns) {
  const { unreachableSince, unreachableWarnedAt, unreachableSuspendedAt } = connection
  const days = suspendAfterDays()
  if (!unreachableSince) return null
  if (!unreachableSuspendedAt && (!unreachableWarnedAt || days === 0)) return null
  return {
    since: unreachableSince.toISOString(),
    suspendsAt:
      unreachableWarnedAt && !unreachableSuspendedAt
        ? new Date(unreachableWarnedAt.getTime() + days * DAY_MS).toISOString()
        : null,
    suspendedAt: unreachableSuspendedAt?.toISOString() ?? null,
  }
}
