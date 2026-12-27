import type { RetryFailedJobGroupResponse } from '@/hooks/use-queues'
import { formatNumber } from '@/lib/utils'

/** Enough to tell two long errors apart that start the same. */
const REASON_END_LENGTH = 60

export function countJobs(count: number): string {
  return `${formatNumber(count)} ${count === 1 ? 'job' : 'jobs'}`
}

/** Splits a long error so that its end can be shown when the middle does not fit. */
export function splitLongReason(reason: string): [start: string, end: string | null] {
  if (reason.length <= 3 * REASON_END_LENGTH) return [reason, null]
  const wordStart = reason.indexOf(' ', reason.length - REASON_END_LENGTH)
  const cut = wordStart === -1 ? reason.length - REASON_END_LENGTH : wordStart
  return [reason.slice(0, cut), reason.slice(cut).trim()]
}

/** Says what happened to every job the person confirmed, not only to the retried ones. */
export function describeRetryResult(result: RetryFailedJobGroupResponse): {
  tone: 'success' | 'warning' | 'error'
  title: string
  description?: string
} {
  const { requested, retried, skipped, failed, unconfirmed, remaining } = result
  if (skipped === requested) {
    return {
      tone: 'warning',
      title: 'Nothing left to retry',
      description: 'These jobs were retried, removed, or failed again since the list was loaded.',
    }
  }
  const details = [
    skipped > 0 &&
      `${countJobs(skipped)} skipped: retried, removed, or failed again since the list was loaded.`,
    failed > 0 && `${countJobs(failed)} could not be retried.`,
    unconfirmed > 0 && `${countJobs(unconfirmed)} may have been retried: Redis did not confirm it.`,
    remaining > 0 && `${countJobs(remaining)} not attempted. Retry the group again to continue.`,
  ].filter(Boolean)
  const incomplete = failed > 0 || unconfirmed > 0 || remaining > 0
  return {
    tone: retried === 0 ? 'error' : incomplete ? 'warning' : 'success',
    title:
      retried === requested
        ? `Retried ${countJobs(retried)}`
        : `Retried ${formatNumber(retried)} of ${countJobs(requested)}`,
    description: details.length > 0 ? details.join(' ') : undefined,
  }
}
