/** Set once people were told that Redis is gone, and until it answers or somebody reconnects. */
export interface ConnectionOutage {
  since: string
  /** Null when it is suspended already. */
  suspendsAt: string | null
  suspendedAt: string | null
}

/**
 * Enabled, not paused by the plan and not suspended as unreachable: its queues, workers and alerts
 * are reachable.
 */
export function isUsableConnection(connection: {
  enabled?: boolean | null
  suspended?: boolean | null
  unreachable?: ConnectionOutage | null
}): boolean {
  return (
    connection.enabled !== false &&
    connection.suspended !== true &&
    !connection.unreachable?.suspendedAt
  )
}

/** "December 4", for the day of an outage or a suspension. In UTC, like the email about it. */
export function formatOutageDay(value: string): string {
  return new Date(value).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })
}
