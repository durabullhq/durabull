/**
 * Remembers what Redis refuses to the monitor, so that the list of rules can say which of them
 * cannot be checked. One row per connection, written only while something is refused.
 */
import { type AlertRule, alertCheckCursorRepository } from '@durabull/dal'

export const REFUSALS_CURSOR_SCOPE = '__durabull_internal__:refusals'
const MAX_QUEUES = 50
const MAX_AGE_MS = 24 * 60 * 60_000
const SIGNAL_RULE_TYPES = new Set(['workers_missing', 'backlog', 'schedule_missed'])

interface Refusal {
  queueName: string
  reason: string
  /** Nothing can be read, not only what the rules about workers, backlogs and schedules need. */
  isTotal: boolean
}

export function isRuleApplicableToQueue(
  rule: Pick<AlertRule, 'queueName' | 'queueFilterMode' | 'filterQueueNames'>,
  queueName: string
): boolean {
  if (rule.queueFilterMode === 'include') {
    const included = Array.isArray(rule.filterQueueNames) ? rule.filterQueueNames : []
    if (included.length > 0) return included.includes(queueName)
    return rule.queueName === queueName
  }

  if (rule.queueFilterMode === 'exclude') {
    const excluded = Array.isArray(rule.filterQueueNames) ? rule.filterQueueNames : []
    return !excluded.includes(queueName)
  }

  if (rule.queueName !== null) {
    return rule.queueName === queueName
  }

  return true
}

/** The refusals of one poll of a connection. */
export class RefusalLog {
  private readonly refusals: Refusal[] = []
  private readonly tried = new Set<string>()
  private readonly answered = new Set<string>()

  start(queueName: string): void {
    this.tried.add(queueName)
  }

  /** Redis let us read all that the rules of the queue need. */
  clear(queueName: string): void {
    this.answered.add(queueName)
  }

  add(refusal: Refusal): void {
    this.answered.add(refusal.queueName)
    this.refusals.push(refusal)
  }

  /** `previous` is what the last poll stored, `queueNames` are all that this one had to read. */
  async store(connectionId: string, queueNames: string[], previous: unknown): Promise<void> {
    const before = restoreRefusals(previous)
    // A queue that failed for another reason, or had no turn, may still be refused.
    const kept = before.refusals.filter(
      ({ queueName }) => queueNames.includes(queueName) && !this.answered.has(queueName)
    )
    const isUnsure = before.isPartial && queueNames.some((name) => !this.answered.has(name))
    if (this.refusals.length === 0) {
      if (isUnsure || kept.length === before.refusals.length) return
    }
    const refusals = [...this.refusals, ...kept]
    await alertCheckCursorRepository.upsert({
      connectionId,
      queueName: REFUSALS_CURSOR_SCOPE,
      lastCheckedAt: new Date(),
      lastFailedCount: 0,
      lastCompletedCount: 0,
      lastMetricsSnapshot: {
        kind: 'refusals',
        refusals: refusals.slice(0, MAX_QUEUES),
        // The queues that were not tried or not stored are most likely refused as well.
        isPartial:
          refusals.length > MAX_QUEUES ||
          (this.refusals.length > 0 && this.tried.size < queueNames.length),
      },
    })
  }
}

export function restoreRefusals(snapshot: unknown): { refusals: Refusal[]; isPartial: boolean } {
  const { refusals, isPartial } = (snapshot ?? {}) as Record<string, unknown>
  return {
    refusals: Array.isArray(refusals)
      ? refusals.filter(
          (item) => typeof item?.queueName === 'string' && typeof item.reason === 'string'
        )
      : [],
    isPartial: isPartial === true,
  }
}

/** Says for each rule why it cannot be checked, or null. */
export async function findRefusals(
  connectionId: string
): Promise<(rule: AlertRule) => string | null> {
  const row = await alertCheckCursorRepository.findByConnectionQueue(
    connectionId,
    REFUSALS_CURSOR_SCOPE
  )
  if (!row || Date.now() - row.lastCheckedAt.getTime() > MAX_AGE_MS) return () => null
  const { refusals, isPartial } = restoreRefusals(row.lastMetricsSnapshot)
  return (rule) => {
    if (rule.type === 'redis_health') return null
    const refusal = refusals.find(
      ({ queueName, isTotal }) =>
        (isTotal || SIGNAL_RULE_TYPES.has(rule.type)) &&
        (isPartial || isRuleApplicableToQueue(rule, queueName))
    )
    return refusal ? `Redis refuses what this rule needs. ${refusal.reason}` : null
  }
}
