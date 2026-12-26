import type { AlertEvent, AlertRuleType } from '@durabull/dal'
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

/** One line, with connection strings and tokens removed. */
function safeText(value: string, maxLength = MAX_FIELD_LENGTH): string {
  const singleLine = value.replace(/\s+/g, ' ').trim()
  const redacted = String(sanitizeMcpOutput(singleLine, { maxTextLength: maxLength + 1 }).value)
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 1)}…` : redacted
}

export function buildPagerDutyTrigger(input: {
  event: AlertEvent
  ruleName: string
  connectionName: string
  organizationSlug: string | null
}): PagerDutyTriggerEvent {
  const { event } = input
  const connectionWide = event.type === 'redis_health'
  const jobId = jobIdFromEventContext(event.context)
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
  const what =
    event.type === 'job_failed'
      ? `Job ${jobId ?? 'unknown'} failed in ${event.queueName}`
      : event.summary
  const links = [{ href: urls.rule, text: 'Open the alert in Durabull' }]
  if (urls.job) links.push({ href: urls.job, text: 'Open the failed job in Durabull' })
  else if (!connectionWide) links.push({ href: urls.incident, text: 'Open the queue in Durabull' })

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
      ...(connectionWide ? {} : { component: safeText(event.queueName) }),
      group: safeText(input.connectionName),
      class: event.type,
      custom_details: {
        rule: safeText(input.ruleName),
        connection: safeText(input.connectionName),
        ...(connectionWide ? {} : { queue: safeText(event.queueName) }),
        ...measurements(event.context),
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
