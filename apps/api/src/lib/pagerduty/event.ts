import { ALSO_FIRED_FOR, type AlertEvent, type AlertRuleType } from '@durabull/dal'
import { sanitizeMcpOutput } from '@durabull/mcp/safety/sanitize-output'
import { buildIncidentUrls, jobIdFromEventContext } from '../slack/alerts'
import type { PagerDutySeverity, PagerDutyTriggerEvent } from './client'

/** PagerDuty's limit for `payload.summary`. */
export const PAGERDUTY_SUMMARY_MAX_LENGTH = 1024
const MAX_FIELD_LENGTH = 255
const MAX_CONTEXT_FIELDS = 30

/**
 * PagerDuty services with severity-based urgency treat `warning` and `info` as low urgency, which
 * does not wake anyone. Whoever routes a rule to PagerDuty wants to be paged, so no incident is
 * less than an `error`.
 */
const SEVERITY_BY_RULE_TYPE: Partial<Record<AlertRuleType, PagerDutySeverity>> = {
  redis_health: 'critical',
  queue_stalled: 'critical',
  workers_missing: 'critical',
}

export function pagerDutySeverity(ruleType: string): PagerDutySeverity {
  return SEVERITY_BY_RULE_TYPE[ruleType as AlertRuleType] ?? 'error'
}

/**
 * One key per Durabull incident. Every retry repeats it, so PagerDuty never opens a second
 * incident, and a late `resolve` of an older incident can never close a newer one.
 */
export function pagerDutyDedupKey(alertEventId: string): string {
  return `durabull-${alertEventId}`
}

/** One page for the failed jobs that are not paged one by one. */
export interface PagerDutySummary {
  count: number
  /** The scan stopped at its limit, so there may be more. */
  atLeast: boolean
  queues: string[]
  /** The other alerts in it. The incident stays open until all of them are resolved. */
  eventIds: string[]
}

/**
 * An alert that announces others too (alert-announcements.ts) ends by saying that it is only about
 * its own queue. A page that stands for the others is not: closing it would be a false all-clear.
 */
function ownSummary(event: AlertEvent, standsForOthers: boolean): string {
  if (!standsForOthers) return event.summary
  const [own = '', named] = event.summary.split(ALSO_FIRED_FOR)
  const others = named?.replace(/ Their incidents are in Durabull; this one is only about .*$/s, '')
  // Without their names if the alert speaks for itself again.
  const fired = others ? `${ALSO_FIRED_FOR}${others}` : '. The rule also fired for other queues.'
  return `${own}${fired} This page stays open until all of them recover.`
}

function summaryText({ count, atLeast, queues }: PagerDutySummary): string {
  const where = queues.length === 1 ? queues[0] : `${queues.length} queues`
  return `${atLeast ? 'At least ' : ''}${count} more ${count === 1 ? 'job' : 'jobs'} failed in ${where}`
}

/** One line, with connection strings and tokens removed. */
function safeText(value: string, maxLength = MAX_FIELD_LENGTH): string {
  const singleLine = value.replace(/\s+/g, ' ').trim()
  const redacted = String(sanitizeMcpOutput(singleLine, { maxTextLength: maxLength + 1 }).value)
  if (redacted.length <= maxLength) return redacted
  // A cut in the middle of an emoji leaves half of it, which is not valid text.
  return `${redacted.slice(0, maxLength - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
}

export function buildPagerDutyTrigger(input: {
  event: AlertEvent
  ruleName: string
  connectionName: string
  organizationSlug: string | null
  summary?: PagerDutySummary
  /** Other queues share this page, so it stays open until they have recovered too. */
  standsForOthers?: boolean
}): PagerDutyTriggerEvent {
  const { event, summary } = input
  const connectionWide = event.type === 'redis_health'
  const jobId = summary ? null : jobIdFromEventContext(event.context)
  const queue = summary && summary.queues.length > 1 ? null : event.queueName
  const urls = buildIncidentUrls({
    organizationSlug: input.organizationSlug,
    connectionId: event.connectionId,
    queueName: event.queueName,
    ruleId: event.alertRuleId,
    eventType: event.type,
    jobId,
  })
  // A job's failure reason is written by the customer's worker and can quote job data, so it stays
  // in Durabull, one click away. The summary of a failed job would contain it.
  const what = summary
    ? summaryText(summary)
    : event.type === 'job_failed'
      ? `Job ${jobId ?? 'unknown'} failed in ${event.queueName}`
      : ownSummary(event, input.standsForOthers ?? false)
  const links = [{ href: urls.rule, text: 'Open the alert in Durabull' }]
  if (urls.job) links.push({ href: urls.job, text: 'Open the failed job in Durabull' })
  else if (!connectionWide && queue)
    links.push({ href: urls.incident, text: 'Open the queue in Durabull' })

  return {
    event_action: 'trigger',
    dedup_key: pagerDutyDedupKey(event.id),
    client: 'Durabull',
    client_url: urls.rule,
    links,
    payload: {
      summary: safeText(
        `[${safeText(input.connectionName, 100)}] ${what}`,
        PAGERDUTY_SUMMARY_MAX_LENGTH
      ),
      source: safeText(input.connectionName) || 'Durabull',
      severity: pagerDutySeverity(event.type),
      timestamp: event.firedAt.toISOString(),
      ...(connectionWide || !queue ? {} : { component: safeText(queue) }),
      group: safeText(input.connectionName),
      class: event.type,
      custom_details: {
        rule: safeText(input.ruleName),
        connection: safeText(input.connectionName),
        ...(connectionWide || !queue ? {} : { queue: safeText(queue) }),
        ...(summary
          ? {
              failed_jobs: summary.count,
              failed_jobs_is_minimum: summary.atLeast,
              queues: safeText(summary.queues.join(', '), PAGERDUTY_SUMMARY_MAX_LENGTH),
            }
          : measurements(event.context)),
        ...(jobId ? { job_id: safeText(jobId) } : {}),
        durabull_incident_id: event.id,
      },
    },
  }
}

/** The numbers behind the alert. Texts are left out: only numbers cannot carry a secret. */
function measurements(context: unknown): Record<string, number> {
  if (typeof context !== 'object' || context === null) return {}
  return Object.fromEntries(
    Object.entries(context)
      .filter((entry): entry is [string, number] => Number.isFinite(entry[1]))
      .slice(0, MAX_CONTEXT_FIELDS)
  )
}

export function buildPagerDutyTestTrigger(input: {
  dedupKey: string
  destinationName: string
  settingsUrl: string
}): PagerDutyTriggerEvent {
  return {
    event_action: 'trigger',
    dedup_key: input.dedupKey,
    client: 'Durabull',
    client_url: input.settingsUrl,
    links: [{ href: input.settingsUrl, text: 'Open alert destinations in Durabull' }],
    payload: {
      summary: 'Test from Durabull: this incident closes by itself, no action needed',
      source: 'Durabull',
      severity: 'info',
      timestamp: new Date().toISOString(),
      class: 'test',
      custom_details: { destination: safeText(input.destinationName), test: true },
    },
  }
}
