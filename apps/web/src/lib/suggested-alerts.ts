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
}

const BACKLOG_MAX = 10_000_000

/** 1234 -> 1300: round up to two digits, so a derived threshold reads like one a person chose. */
function roundUp(value: number): number {
  const step = 10 ** Math.max(0, Math.floor(Math.log10(value)) - 1)
  return Math.ceil(value / step) * step
}

interface QueueCounts {
  waiting: number
  prioritized: number
}

interface LoadedQueues {
  queues: Array<{ jobCounts: QueueCounts }>
  totalJobCounts: QueueCounts
}

const waitingJobs = (counts: QueueCounts) => counts.waiting + counts.prioritized

/**
 * The most jobs waiting in one queue, from a queue list that is already loaded.
 * The list may be one page: a queue that is not on it cannot hold more than
 * what the listed ones leave of the connection's total.
 */
export function busiestQueueWaiting(list: LoadedQueues): number {
  const listed = list.queues.map((queue) => waitingJobs(queue.jobCounts))
  const unlisted =
    waitingJobs(list.totalJobCounts) - listed.reduce((sum, waiting) => sum + waiting, 0)
  return Math.max(0, unlisted, ...listed)
}

/** Most useful first: a plan with little room gets the first ones. */
export function buildSuggestedAlerts(options: {
  hasSchedules: boolean
  /** Undefined while the app has not loaded the queues of the connection. */
  busiestWaiting?: number
}): SuggestedAlert[] {
  const draftOf = (key: AlertRuleTemplate['key']): AlertRuleDraft => {
    const template = getAlertRuleTemplate(key)
    if (!template) throw new Error(`Unknown alert rule template: ${key}`)
    return { ...template.apply(createAlertRuleDraft()), name: template.name }
  }

  const failures = draftOf('failure-spike')
  const workers = draftOf('workers-gone')
  const backlog = draftOf('growing-backlog')
  const waiting = options.busiestWaiting ?? 0
  // Quiet on the queues as they are: twice what waits now, never below the template.
  const raised = waiting > 0 ? Math.min(BACKLOG_MAX, roundUp(waiting * 2)) : 0
  const isRaised = raised > Number(backlog.backlogMinWaiting)
  if (isRaised) backlog.backlogMinWaiting = String(raised)

  const suggestions: SuggestedAlert[] = [
    {
      key: 'failure-spike',
      draft: failures,
      condition: `${failures.failureThresholdCount} or more jobs fail in one queue within ${failures.failureThresholdWindowMinutes} minutes.`,
      reason: 'A bad deploy or a broken API shows up here first.',
    },
    {
      key: 'workers-gone',
      draft: workers,
      condition: `Jobs are waiting and no worker has been connected for ${workers.workersMissingMinutes} minutes.`,
      reason: 'Nothing fails when workers are down, so it is easy to miss.',
    },
    {
      key: 'growing-backlog',
      draft: backlog,
      condition: `${formatNumber(Number(backlog.backlogMinWaiting))} or more jobs have been waiting in one queue for ${backlog.backlogMinutes} minutes.`,
      reason: isRaised
        ? `Your workers cannot keep up. Set above the up to ${formatNumber(waiting)} jobs waiting in one queue now.`
        : 'Your workers cannot keep up with new jobs.',
    },
  ]

  if (options.hasSchedules) {
    const schedule = draftOf('missed-schedule')
    suggestions.push({
      key: 'missed-schedule',
      draft: schedule,
      condition: `A scheduled job has not started ${schedule.scheduleMissedGraceMinutes} minutes after it was due.`,
      reason: 'A run that never starts leaves no failed job behind.',
    })
  }

  return suggestions
}

const STORAGE_PREFIX = 'durabull:suggested-alerts-dismissed:'

// Storage can be unavailable (private browsing); "Not now" then holds until the page is reloaded.
const dismissedInMemory = new Set<string>()

export function areSuggestedAlertsDismissed(connectionId: string): boolean {
  if (dismissedInMemory.has(connectionId)) return true
  try {
    return localStorage.getItem(STORAGE_PREFIX + connectionId) !== null
  } catch {
    return false
  }
}

export function setSuggestedAlertsDismissed(connectionId: string, dismissed: boolean): void {
  if (dismissed) dismissedInMemory.add(connectionId)
  else dismissedInMemory.delete(connectionId)
  try {
    if (dismissed) localStorage.setItem(STORAGE_PREFIX + connectionId, '1')
    else localStorage.removeItem(STORAGE_PREFIX + connectionId)
  } catch {
    // Best effort: the in-memory answer still applies.
  }
}
