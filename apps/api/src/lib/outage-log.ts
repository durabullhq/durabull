const DAY_MS = 24 * 60 * 60_000
// An outage that ends and starts again within this time is not worth another line.
const REPEAT_MS = 10 * 60_000
// Shorter interruptions are over before anyone could look, so their end is not reported.
const WORTH_REPORTING_MS = 60_000
// Per outage, for a server whose errors never read the same twice.
const MAX_CAUSES = 5

interface Entry {
  /** Start of the current outage, or null while everything works. */
  since: number | null
  lastFailureAt: number
  /** When each cause was last written to the log, in this outage or shortly before it. */
  loggedAt: Map<string, number>
}

/** Ports, addresses and counters differ between attempts that fail for the same cause. */
function causeOf(reason: string): string {
  return reason.replace(/\d+/g, '#')
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 120) return `${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`
}

/**
 * Reports what is down when that changes, not with every attempt: once when it fails, once for each
 * further cause, once a day while it lasts, and once when it works again.
 */
export class OutageLog {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly subject: string) {}

  failed(key: string, label: string, reason: string): void {
    const now = Date.now()
    const entry: Entry = this.entries.get(key) ?? {
      since: null,
      lastFailureAt: now,
      loggedAt: new Map(),
    }
    this.entries.set(key, entry)
    entry.lastFailureAt = now
    if (entry.since === null) {
      entry.since = now
      for (const [cause, at] of entry.loggedAt) {
        if (now - at >= REPEAT_MS) entry.loggedAt.delete(cause)
      }
    }

    const { since } = entry
    const cause = causeOf(reason)
    const loggedAt = entry.loggedAt.get(cause)
    const reported = loggedAt !== undefined && loggedAt >= since
    if (loggedAt === undefined) {
      const causes = [...entry.loggedAt.values()].filter((at) => at >= since)
      if (causes.length >= MAX_CAUSES) return
    } else if (now - loggedAt < (reported ? DAY_MS : REPEAT_MS)) {
      return
    }

    entry.loggedAt.set(cause, now)
    console.error(
      reported
        ? `❌ ${this.subject} still unavailable (${label}) since ${new Date(since).toISOString()}: ${reason}`
        : `❌ ${this.subject} unavailable (${label}): ${reason}`
    )
  }

  recovered(key: string, label: string): void {
    const entry = this.entries.get(key)
    if (!entry || entry.since === null) return
    const { since } = entry
    entry.since = null
    const lasted = Date.now() - since
    const reported = [...entry.loggedAt.values()].some((loggedAt) => loggedAt >= since)
    if (!reported || lasted < WORTH_REPORTING_MS) return
    console.log(`✅ ${this.subject} available again (${label}) after ${formatDuration(lasted)}`)
  }

  isDown(key: string): boolean {
    return typeof this.entries.get(key)?.since === 'number'
  }

  /** For something that was changed or removed: its next failure is news. */
  forget(key: string): void {
    this.entries.delete(key)
  }

  /** Drops what works again, and what nobody has tried to reach for a day. */
  prune(): void {
    const now = Date.now()
    for (const [key, { since, lastFailureAt }] of this.entries) {
      if (now - lastFailureAt >= (since === null ? REPEAT_MS : DAY_MS)) this.entries.delete(key)
    }
  }
}
