import {
  QUEUE_HISTORY_ROLLUP_MINUTES,
  QUEUE_HISTORY_SAMPLE_MINUTES,
  type WeeklyConnectionPeriod,
  type WeeklyConnectionStats,
  type WeeklyEmailOrganization,
  weeklyEmailRepository,
} from '@durabull/dal'
import type { WeeklySummaryEmailProps } from '@durabull/email'
import { env } from '@durabull/env'
import { getVisibleHistoryDays } from '../billing/entitlements'
import { getRedisHealthRetentionDays } from './redis-health-history'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS

export const MAX_CONNECTIONS = 50
const WORST_QUEUES = 3
/**
 * Time without counts that is not worth a remark: every restart of the server costs about five
 * minutes. An hour of a week, half an hour of a day.
 */
const MAX_SILENT_GAP_MS = HOUR_MS
const SILENT_GAP_SHARE = 1 / 48
/**
 * The week before may lack its first hours, because Team keeps exactly 14 days and the email goes
 * out some hours into Monday. A failure rate survives that; much less would not be the same week.
 */
const COMPARABLE_COVERAGE = 0.8

export type WeeklyReport = Omit<WeeklySummaryEmailProps, 'unsubscribeUrl'> & { subject: string }

interface HistoryRange {
  resolutionMinutes: number
  from: Date
  to: Date
  previousFrom: Date | null
  /** Null when the whole week is visible. */
  shortDays: number | null
}

/** What may be read: the reported week if history reaches back that far, else what there is. */
function historyRange(
  weekStart: Date,
  weekEnd: Date,
  visibleDays: number,
  now: Date
): HistoryRange {
  const visibleFrom = now.getTime() - visibleDays * DAY_MS
  if (visibleFrom <= weekStart.getTime()) {
    const previousFrom = Math.max(weekStart.getTime() - WEEK_MS, visibleFrom)
    return {
      resolutionMinutes: QUEUE_HISTORY_ROLLUP_MINUTES,
      from: weekStart,
      to: weekEnd,
      previousFrom: previousFrom < weekStart.getTime() ? new Date(previousFrom) : null,
      shortDays: null,
    }
  }
  // Hourly rows follow with a delay, five-minute ones are only kept for a day.
  const resolutionMinutes =
    visibleDays <= 1 ? QUEUE_HISTORY_SAMPLE_MINUTES : QUEUE_HISTORY_ROLLUP_MINUTES
  return {
    resolutionMinutes,
    from: new Date(visibleFrom),
    to: now,
    previousFrom: null,
    shortDays: visibleDays,
  }
}

/** Null when there is nothing worth an email: no job moved and no incident opened or ended. */
export async function buildWeeklyReport(
  organization: WeeklyEmailOrganization,
  weekStart: Date,
  now: Date
): Promise<WeeklyReport | null> {
  const weekEnd = new Date(weekStart.getTime() + WEEK_MS)
  const planDays = await getVisibleHistoryDays(organization.id)
  const storedDays = getRedisHealthRetentionDays()
  const visibleDays = Math.min(planDays ?? storedDays, storedDays)
  const range = historyRange(weekStart, weekEnd, visibleDays, now)

  const [connections, incidents] = await Promise.all([
    weeklyEmailRepository.listConnections(organization.id, MAX_CONNECTIONS),
    weeklyEmailRepository.countIncidents(organization.id, weekStart, weekEnd),
  ])
  // One after the other: this is background work and must not take the database's attention.
  const measured: Array<{ id: string; name: string; stats: WeeklyConnectionStats }> = []
  for (const { id, name } of connections) {
    const stats = await weeklyEmailRepository.summarizeConnection({ connectionId: id, ...range })
    measured.push({ id, name, stats })
  }

  const recorded = measured.flatMap(({ stats }) => (stats.current ? [stats.current] : []))
  const total = (periods: WeeklyConnectionPeriod[], key: keyof WeeklyConnectionPeriod) =>
    periods.reduce((sum, period) => sum + period[key], 0)
  const finished = total(recorded, 'completed') + total(recorded, 'failures')
  const active = finished > 0 || total(recorded, 'added') > 0
  if (!active && incidents.opened === 0 && incidents.resolved === 0) return null

  const rangeMs = range.to.getTime() - range.from.getTime()
  const silentGapMs = Math.min(MAX_SILENT_GAP_MS, rangeMs * SILENT_GAP_SHARE)
  const gaps = measured.flatMap(({ stats }) => {
    const missingMs = rangeMs - (stats.current?.countedSeconds ?? 0) * 1_000
    if (missingMs <= silentGapMs) return []
    // Each connection gets the reason that explains most of its gap.
    return [stats.refusedSeconds * 1_000 >= missingMs / 2 ? 'refused' : 'incomplete']
  })
  const refused = gaps.filter((reason) => reason === 'refused').length
  const incomplete = gaps.length - refused
  const uncounted = total(recorded, 'uncountedQueues')
  const unread = total(recorded, 'unreadQueues')
  const omittedConnections = (connections[0]?.total ?? 0) - connections.length
  const allCounted = uncounted + unread + gaps.length + omittedConnections === 0

  const base = env.APP_BASE_URL.replace(/\/+$/, '')
  const organizationUrl = `${base}/${encodeURIComponent(organization.slug)}`
  const describeQueue = (connection: { id: string; name: string }, name: string | null) => {
    const connectionUrl = `${organizationUrl}/c/${encodeURIComponent(connection.id)}`
    return {
      name: name === null ? 'a removed queue' : shorten(name),
      connectionName: shorten(connection.name),
      url: name === null ? connectionUrl : `${connectionUrl}/queues/${encodeURIComponent(name)}`,
    }
  }

  const worstQueues = measured
    .flatMap((connection) =>
      connection.stats.worst.map((queue) => ({
        ...describeQueue(connection, queue.name),
        failed: queue.failures,
        failureRate: queue.countable ? queue.failures / (queue.failures + queue.completed) : null,
      }))
    )
    .sort((a, b) => b.failed - a.failed)
    .slice(0, WORST_QUEUES)

  const slowest = measured
    .flatMap((connection) => {
      const wait = connection.stats.longestWait
      return wait ? [{ connection, ...wait }] : []
    })
    .sort((a, b) => b.seconds - a.seconds)[0]
  // What was not read may have had a backlog.
  const nothingWaited =
    measured.length > 0 &&
    measured.every(({ stats }) => stats.current?.peakWaiting === 0) &&
    unread + refused === 0

  // Both rates have to be about the same queues, or the difference would only be their mix.
  const isComparable = (period: WeeklyConnectionPeriod | null) =>
    period !== null &&
    period.countedSeconds * 1_000 >= WEEK_MS * COMPARABLE_COVERAGE &&
    period.uncountedQueues + period.unreadQueues === 0
  const previous = measured.flatMap(({ stats }) => (stats.previous ? [stats.previous] : []))
  const comparable = measured.every(
    ({ stats }) =>
      (!stats.current && !stats.previous) ||
      (isComparable(stats.current) && isComparable(stats.previous))
  )
  const failureRate = rateOf(recorded)

  const notes: string[] = []
  if (range.shortDays !== null) {
    const kept = range.shortDays === 1 ? '24 hours' : `${range.shortDays} days`
    const place = planDays !== null && planDays <= storedDays ? 'on your plan' : 'on this server'
    notes.push(
      `Queue history is kept for ${kept} ${place}, so the job numbers cover that time and not the whole week.`
    )
  }
  if (uncounted > 0) {
    notes.push(
      `Finished jobs of ${quantity(uncounted, 'queue')} could not be fully counted, so the failure rate leaves ${uncounted === 1 ? 'it' : 'them'} out.`
    )
  }
  if (refused > 0) {
    notes.push(
      `Durabull was not allowed to read the queues of ${quantity(refused, 'connection')} for some or all of the time, so their jobs are missing here. Please check the permissions of the Redis user.`
    )
  }
  if (unread > 0) notes.push(`${quantity(unread, 'queue')} could not be recorded.`)
  if (incomplete > 0) {
    notes.push(
      `${quantity(incomplete, 'connection')} could only be recorded for part of the time, so the real numbers can be higher.`
    )
  }
  if (omittedConnections > 0) {
    notes.push(`Covers the first ${connections.length} connections by name.`)
  }

  const processed = finished > 0 || allCounted ? { count: finished, atLeast: !allCounted } : null
  const shortPeriod =
    range.shortDays === null
      ? null
      : range.shortDays === 1
        ? 'in the last 24 hours'
        : `in the last ${range.shortDays} days`
  return {
    subject: subjectOf(organization.name, processed, shortPeriod, incidents.opened),
    organizationName: shorten(organization.name),
    week: formatWeek(weekStart),
    shortPeriod,
    processed,
    failureRate,
    nothingFinished: failureRate === null && allCounted,
    nothingRead: recorded.length === 0,
    previousFailureRate:
      range.shortDays === null ? (comparable ? rateOf(previous) : null) : undefined,
    worstQueues,
    longestWait: slowest
      ? {
          state: 'known',
          seconds: slowest.seconds,
          ...describeQueue(slowest.connection, slowest.name),
        }
      : { state: nothingWaited ? 'none' : 'unknown' },
    incidents,
    notes,
    analyticsUrl: `${organizationUrl}/analytics`,
    incidentsUrl: `${organizationUrl}/alerts`,
    settingsUrl: `${organizationUrl}/settings/notifications`,
  }
}

/** Only from queues whose completed and failed jobs were both counted. */
function rateOf(periods: WeeklyConnectionPeriod[]): number | null {
  const failed = periods.reduce((sum, period) => sum + period.countableFailures, 0)
  const all = periods.reduce((sum, period) => sum + period.countableCompleted, failed)
  return all > 0 ? failed / all : null
}

function subjectOf(
  organizationName: string,
  processed: WeeklyReport['processed'],
  shortPeriod: string | null,
  opened: number
): string {
  const parts: string[] = []
  if (processed) {
    const jobs = quantity(processed.count, 'job')
    parts.push(
      `${processed.atLeast ? 'at least ' : ''}${jobs} processed ${shortPeriod ?? 'last week'}`
    )
  }
  if (opened > 0 || parts.length === 0) parts.push(quantity(opened, 'incident'))
  return `${shorten(organizationName, 60)}: ${parts.join(', ')}`
}

function quantity(count: number, noun: string): string {
  return `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`
}

/** Names are free text: control characters would break the subject, and long ones the layout. */
function shorten(name: string, length = 80): string {
  const clean = name.replace(/\p{C}+/gu, ' ').trim()
  const characters = [...clean]
  return characters.length > length ? `${characters.slice(0, length - 1).join('')}…` : clean
}

/** "December 14 – 20, 2026 (UTC)" */
export function formatWeek(weekStart: Date): string {
  const last = new Date(weekStart.getTime() + 6 * DAY_MS)
  const month = (date: Date) => date.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
  const sameYear = weekStart.getUTCFullYear() === last.getUTCFullYear()
  const start = `${month(weekStart)} ${weekStart.getUTCDate()}${sameYear ? '' : `, ${weekStart.getUTCFullYear()}`}`
  const end = `${month(last) === month(weekStart) ? '' : `${month(last)} `}${last.getUTCDate()}`
  return `${start} – ${end}, ${last.getUTCFullYear()} (UTC)`
}
