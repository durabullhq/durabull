import { type AlertRule, alertEventRepository } from '@durabull/dal'

const FORGET_AFTER_MS = 2 * 60 * 60_000

type RuleRevision = Pick<AlertRule, 'id' | 'updatedAt'>

interface Scan {
  /** An edited rule can have new channels, which open incidents still have to reach. */
  revision: number
  /** The rule's incidents for this queue when `incidents` was right. */
  fingerprint: string | undefined
  /**
   * The incident of each settled job. Another process may delete and recreate one, and end before
   * it has queued the notifications, so knowing the job alone would not be enough.
   */
  incidents: Map<string, string>
  usedAt: number
}

/** By rule and queue. Holds only jobs of the latest scan, so it cannot outgrow the scan limit. */
const scans = new Map<string, Scan>()

const scanKey = (rule: RuleRevision, queueName: string) => `${rule.id}:${queueName}`

/**
 * Leaves the failed jobs that still need work: no incident yet, or one whose notifications may
 * not have been queued. Failed jobs stay in Redis for weeks and every scan sees them again, so
 * asking for each one individually would be nearly all of the monitor's work and traffic.
 *
 * What an earlier scan found holds only while the fingerprint is the same. Once an incident is
 * deleted or added, all jobs are looked up again, so a job whose incident is gone alerts anew.
 */
export async function withoutSettledJobs(
  rule: RuleRevision,
  queueName: string,
  jobIds: string[],
  options: { toDedupeKey: (jobId: string) => string; fingerprint: string | undefined }
): Promise<string[]> {
  const { toDedupeKey, fingerprint } = options
  const revision = rule.updatedAt.getTime()
  const last = scans.get(scanKey(rule, queueName))
  const known = last?.revision === revision ? last : null
  const isCurrent = fingerprint !== undefined && known?.fingerprint === fingerprint

  const lookUp = isCurrent ? jobIds.filter((id) => !known?.incidents.has(id)) : jobIds
  const events = await alertEventRepository.findJobEvents(rule.id, lookUp.map(toDedupeKey))
  const settled = new Map<string, string>()
  for (const id of jobIds) {
    const incident = known?.incidents.get(id)
    const event = events.get(toDedupeKey(id))
    if (isCurrent && incident) settled.set(id, incident)
    else if (event && (event.settled || event.id === incident)) settled.set(id, event.id)
  }
  scans.set(scanKey(rule, queueName), {
    revision,
    fingerprint,
    incidents: settled,
    usedAt: Date.now(),
  })
  return jobIds.filter((id) => !settled.has(id))
}

/**
 * The job's notifications are queued for every channel of this rule revision. From here on the
 * delivery sweep retries them, also when a channel keeps failing.
 */
export function settleFailedJob(
  rule: RuleRevision,
  queueName: string,
  jobId: string,
  incidentId: string
): void {
  const scan = scans.get(scanKey(rule, queueName))
  if (scan?.revision === rule.updatedAt.getTime()) scan.incidents.set(jobId, incidentId)
}

/** Forgets rules and queues that are no longer scanned. */
export function forgetOldScans(now = Date.now()): void {
  for (const [key, scan] of scans) {
    if (now - scan.usedAt > FORGET_AFTER_MS) scans.delete(key)
  }
}

export const __settledFailedJobsTestUtils = { scans, FORGET_AFTER_MS }
