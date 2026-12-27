import {
  type AlertRuleDraft,
  type AlertRuleTemplate,
  createAlertRuleDraft,
  getAlertRuleTemplate,
} from '@/components/alerts/alert-rule-form'
import { formatNumber } from '@/lib/utils'

/**
 * The alert rules offered for a connection that has none. Each one is a rule
 * template, so its condition stays the one the rule editor offers.
 */
export interface SuggestedAlert {
  key: AlertRuleTemplate['key']
  draft: AlertRuleDraft
  /** What has to happen, with the numbers of the draft. */
  condition: string
  /** Why it is worth knowing. */
  reason: string
  /** Why it cannot be turned on. Undefined when it can. */
  unavailable?: string
  /** Left for the user to select: its limit is not based on a measurement, so it might report what is normal. */
  isUncertain?: boolean
}

/** Measured by the server. Null is "not known". */
export interface SuggestedAlertFacts {
  hasSchedules: boolean | null
  mostWaiting: number | null
  mostFailuresLastHour: number | null
  /** The most in one queue within ten minutes of that hour. */
  mostFailuresTenMinutes: number | null
  /** Projected from less than an hour. */
  failuresEstimated: boolean
  /** Some queue has failures, but too few or too recent ones to say what is normal. */
  failuresUnclear: boolean
  /** The permission that Redis refused, for users to read. */
  problem?: string | null
}

// What the server accepts.
const BACKLOG_MAX = 10_000_000
const FAILURES_MAX = 10_000

/** 1234 -> 1300: round up to two digits, so a derived threshold reads like one a person chose. */
function roundUp(value: number): number {
  const step = 10 ** Math.max(0, Math.floor(Math.log10(value)) - 1)
  return Math.ceil(value / step) * step
}

/** Most useful first: a plan with little room gets the first ones. */
export function buildSuggestedAlerts(facts: SuggestedAlertFacts): SuggestedAlert[] {
  const draftOf = (key: AlertRuleTemplate['key']): AlertRuleDraft => {
    const template = getAlertRuleTemplate(key)
    if (!template) throw new Error(`Unknown alert rule template: ${key}`)
    return { ...template.apply(createAlertRuleDraft()), name: template.name }
  }

  const failures = draftOf('failure-spike')
  const workers = draftOf('workers-gone')
  const backlog = draftOf('growing-backlog')

  // A refused permission is named above the suggestions, so other causes would only mislead.
  const examples = facts.problem
    ? ''
    : ', for example because no queues have been found yet, there are more than 500 queues, or Redis did not answer in time'
  const notMeasured = `could not be measured${examples}. If you turn it on, check its limit on the Rules page.`

  // Three times the average of the last hour, and above its worst ten minutes, so that the usual
  // failures of a busy queue stay quiet, also when they come in bursts. A failure rate would fit such queues better, but without BullMQ metrics it cannot be
  // decided on exactly those: their event stream covers too short a time.
  const failuresLastHour = facts.mostFailuresLastHour ?? 0
  const failuresTenMinutes = facts.mostFailuresTenMinutes ?? 0
  // Steady failures are a sixth of the hour in ten minutes.
  const isBursty = failuresTenMinutes > failuresLastHour / 4
  const allowed = Math.max((failuresLastHour / 12) * 3, failuresTenMinutes * 1.5)
  const failureLimit = allowed > 0 ? roundUp(allowed) : 0
  const failuresRaised = failureLimit > Number(failures.failureThresholdCount)
  const failuresTooMany = failureLimit > FAILURES_MAX
  if (failuresRaised && !failuresTooMany) failures.failureThresholdCount = String(failureLimit)
  const failuresText = `${facts.failuresEstimated ? 'about ' : ''}${formatNumber(failuresLastHour)}`

  // Twice what waits now, so that the rule does not fire on the queues as they are.
  const waiting = facts.mostWaiting ?? 0
  const backlogLimit = waiting > 0 ? roundUp(waiting * 2) : 0
  const backlogRaised = backlogLimit > Number(backlog.backlogMinWaiting)
  const backlogTooLarge = backlogLimit > BACKLOG_MAX
  if (backlogRaised && !backlogTooLarge) backlog.backlogMinWaiting = String(backlogLimit)

  // The limit is a number of jobs, so a queue with fewer jobs stays below it whatever happens.
  const quietBelow =
    (Number(failures.failureThresholdCount) * 60) / Number(failures.failureThresholdWindowMinutes)
  const quietQueues = ` It does not notice a quiet queue: with fewer than about ${formatNumber(quietBelow)} jobs an hour, all of them can fail. For such queues, add a failure rate rule with a small minimum sample.`

  const describeFailureLimit = () => {
    if (facts.failuresUnclear)
      return ' Not selected: a queue has failed jobs, but only from a short time or a single burst, so how many are normal is not known. If you turn it on, check its limit on the Rules page.'
    if (facts.mostFailuresLastHour === null)
      return ` Not selected: how many jobs fail normally ${notMeasured}`
    if (!failuresRaised) return ''
    if (isBursty)
      return ` The limit is above the ${formatNumber(failuresTenMinutes)} jobs that failed within 10 minutes in one queue in the last hour.`
    if (facts.failuresEstimated)
      return ` The limit allows for ${failuresText} failed jobs an hour in one queue. That is an estimate from less than an hour, so check the limit on the Rules page later.`
    return ` The limit allows for the ${failuresText} jobs that failed in one queue in the last hour.`
  }

  const suggestions: SuggestedAlert[] = [
    {
      key: 'failure-spike',
      draft: failures,
      condition: `Any queue has ${formatNumber(Number(failures.failureThresholdCount))} or more failed jobs within ${failures.failureThresholdWindowMinutes} minutes.`,
      reason: `A bad deploy or a broken API shows up here first.${describeFailureLimit()}${failuresTooMany ? '' : quietQueues}`,
      ...(facts.failuresUnclear || facts.mostFailuresLastHour === null
        ? { isUncertain: true }
        : {}),
      ...(failuresTooMany
        ? {
            unavailable: `Not available: ${failuresText} jobs an hour fail in one queue, and the limit cannot be set safely above that. The maximum is ${formatNumber(FAILURES_MAX)} in ${failures.failureThresholdWindowMinutes} minutes.`,
          }
        : {}),
    },
    {
      key: 'workers-gone',
      draft: workers,
      condition: `Any queue has waiting jobs and has had no worker for ${workers.workersMissingMinutes} minutes.`,
      // Some Redis servers do not let the monitor list their clients, and it only knows once it tries.
      reason:
        'Nothing fails when workers are down, so it is easy to miss. If this Redis does not show its workers, the rule is listed as “Cannot be checked”.',
    },
    {
      key: 'growing-backlog',
      draft: backlog,
      condition: `Any queue has had ${formatNumber(Number(backlog.backlogMinWaiting))} or more waiting jobs for ${backlog.backlogMinutes} minutes.`,
      reason:
        facts.mostWaiting === null
          ? `Your workers cannot keep up. Not selected: how many jobs wait normally ${notMeasured}`
          : backlogRaised
            ? `Your workers cannot keep up. The limit is above the ${formatNumber(waiting)} jobs waiting in one queue now.`
            : 'Your workers cannot keep up with new jobs.',
      // Many busy queues always have more than the default waiting.
      ...(facts.mostWaiting === null ? { isUncertain: true } : {}),
      ...(backlogTooLarge
        ? {
            unavailable: `Not available: one queue already has ${formatNumber(waiting)} jobs waiting, and the limit cannot be set safely above that. The maximum is ${formatNumber(BACKLOG_MAX)}.`,
          }
        : {}),
    },
  ]

  if (facts.hasSchedules) {
    const schedule = draftOf('missed-schedule')
    suggestions.push({
      key: 'missed-schedule',
      draft: schedule,
      condition: `A scheduled job in any queue has not started ${schedule.scheduleMissedGraceMinutes} minutes after it was due.`,
      reason:
        'A run that never starts leaves no failed job behind. Schedules that ended through a limit or end date are not reported, and neither are stopped ones that look the same.',
    })
  }

  return suggestions
}

/** One yes per connection, kept in this browser. */
function rememberedFlag(prefix: string) {
  // Storage can be unavailable (private browsing); the answer then holds until the page is reloaded.
  const inMemory = new Set<string>()
  return {
    get(connectionId: string): boolean {
      if (inMemory.has(connectionId)) return true
      try {
        return localStorage.getItem(prefix + connectionId) !== null
      } catch {
        return false
      }
    },
    set(connectionId: string, value: boolean): void {
      if (value) inMemory.add(connectionId)
      else inMemory.delete(connectionId)
      try {
        if (value) localStorage.setItem(prefix + connectionId, '1')
        else localStorage.removeItem(prefix + connectionId)
      } catch {
        // Best effort: the in-memory answer still applies.
      }
    },
  }
}

const dismissed = rememberedFlag('durabull:suggested-alerts-dismissed:')
export const areSuggestedAlertsDismissed = dismissed.get
export const setSuggestedAlertsDismissed = dismissed.set

/** Whether the connection had alert rules when they were last loaded: no offer to wait for then. */
const rulesKnown = rememberedFlag('durabull:has-alert-rules:')
export const areAlertRulesKnown = rulesKnown.get
export const setAlertRulesKnown = rulesKnown.set
