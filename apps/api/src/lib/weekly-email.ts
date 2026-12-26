import { weeklyEmailRepository } from '@durabull/dal'
import { isEmailConfigured, sendWeeklySummaryEmail } from '@durabull/email'
import { env } from '@durabull/env'
import { isAuthlessMode } from './authless'
import { backgroundFence, mayContinueBackgroundWork, trackBackgroundTask } from './background-tasks'
import { isQueueHistoryEnabled } from './queue-history-sampler'
import { buildWeeklyReport } from './weekly-email-report'
import { createUnsubscribeToken } from './weekly-email-token'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const WEEK_MS = 7 * DAY_MS
/** 1970-01-05, a Monday. */
const FIRST_MONDAY_MS = 4 * DAY_MS

/**
 * Mondays, 08:00 to 20:00 UTC. No time zone is stored for anybody, and at eight it is there when
 * Monday begins in Europe and in the Americas. UTC has no daylight saving, so the week always has
 * 168 hours. A week whose window has passed is never made up for.
 */
const WINDOW_START_MS = 8 * HOUR_MS
const WINDOW_END_MS = 20 * HOUR_MS

const TICK_MS = MINUTE_MS
export const EMAILS_PER_TICK = 20
export const ORGANIZATIONS_PER_TICK = 20
/** At most one request a second, so that alert emails always find room at the provider. */
const PAUSE_BETWEEN_EMAILS_MS = 1_000
/** After an unclear failure, so that an outage costs few people their email. */
const PAUSE_AFTER_FAILURE_MS = 10 * MINUTE_MS
/** Doubled every time the provider still says that it is too much. */
const FIRST_RATE_LIMIT_PAUSE_MS = 2 * MINUTE_MS
const LONGEST_RATE_LIMIT_PAUSE_MS = 30 * MINUTE_MS
/** Half of what the smallest plan of the provider allows in a day. */
const DEFAULT_MAX_PER_WEEK = 50
const DELIVERY_RETENTION_MS = 60 * DAY_MS

interface WeekProgress {
  weekStart: number
  /** Organizations up to here are done. A new process starts over; the claims are stored. */
  afterTurn: string
  finished: boolean
  pausedUntil: number
  /** Times in a row that the provider said it is too much. */
  rateLimited: number
  /** The organization whose report could not be made last time. */
  failedId: string | null
}

let progress: WeekProgress | null = null
let timer: ReturnType<typeof setInterval> | null = null
let inFlight = false

/** Emails per week, over all organizations. The rest of the provider's quota belongs to alerts. */
function maxPerWeek(): number {
  return env.DURABULL_WEEKLY_EMAIL_MAX_PER_WEEK ?? DEFAULT_MAX_PER_WEEK
}

/** Off unless switched on, and only with accounts, an email provider and something to report. */
export function isWeeklyEmailEnabled(): boolean {
  return (
    env.DURABULL_WEEKLY_EMAIL_ENABLED === true &&
    maxPerWeek() > 0 &&
    isQueueHistoryEnabled() &&
    isEmailConfigured() &&
    !isAuthlessMode() &&
    Boolean(env.BETTER_AUTH_SECRET)
  )
}

/** Start of the week to report at `now`, or null outside the sending window. */
export function weekToReport(now: number): Date | null {
  const monday = Math.floor((now - FIRST_MONDAY_MS) / WEEK_MS) * WEEK_MS + FIRST_MONDAY_MS
  const sinceMonday = now - monday
  if (sinceMonday < WINDOW_START_MS || sinceMonday >= WINDOW_END_MS) return null
  return new Date(monday - WEEK_MS)
}

export function startWeeklyEmail(): void {
  if (timer || !isWeeklyEmailEnabled()) return
  // Another process may have worked in between, so the claims decide where to go on.
  progress = null
  timer = setInterval(() => void trackBackgroundTask(runOnce), TICK_MS)
}

export function stopWeeklyEmail(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** Part of the hourly cleanup, so that records also expire where the summary was turned off. */
export async function pruneWeeklyEmailDeliveries(now = Date.now()): Promise<void> {
  await weeklyEmailRepository.deleteOlderThan(new Date(now - DELIVERY_RETENTION_MS))
}

async function runOnce(): Promise<void> {
  if (inFlight) return
  inFlight = true
  try {
    await runWeeklyEmailTick()
  } catch (error) {
    // Database errors can quote parameters, so only their kind is logged.
    console.error('[weekly-email] Failed:', error instanceof Error ? error.name : 'unknown error')
  } finally {
    inFlight = false
  }
}

export interface WeeklyEmailTickOptions {
  now?: number
  pauseMs?: number
  send?: typeof sendWeeklySummaryEmail
}

/** Sends the next few emails. Without a query outside the window and once everybody has theirs. */
export async function runWeeklyEmailTick(options: WeeklyEmailTickOptions = {}): Promise<number> {
  const { now = Date.now(), pauseMs = PAUSE_BETWEEN_EMAILS_MS } = options
  const send = options.send ?? sendWeeklySummaryEmail
  const weekStart = weekToReport(now)
  if (!weekStart || !isWeeklyEmailEnabled() || !mayContinueBackgroundWork()) return 0

  if (progress?.weekStart !== weekStart.getTime()) {
    progress = {
      weekStart: weekStart.getTime(),
      afterTurn: '',
      finished: false,
      pausedUntil: 0,
      rateLimited: 0,
      failedId: null,
    }
  }
  const week = progress
  if (week.finished || now < week.pausedUntil) return 0

  const organizations = await weeklyEmailRepository.listOrganizations(
    weekStart,
    new Date(weekStart.getTime() + WEEK_MS),
    week.afterTurn,
    ORGANIZATIONS_PER_TICK
  )
  let attempts = 0
  let sent = 0
  for (const organization of organizations) {
    if (attempts >= EMAILS_PER_TICK || !mayContinueBackgroundWork()) return sent
    let report: Awaited<ReturnType<typeof buildWeeklyReport>>
    try {
      report = await buildWeeklyReport(organization, weekStart, new Date(now))
    } catch (error) {
      // Once can be the database. Twice is this organization, and the others must not wait for it.
      if (week.failedId !== organization.id) {
        week.failedId = organization.id
        throw error
      }
      console.error('[weekly-email] Left out an organization whose report keeps failing')
      report = null
    }
    if (report) {
      const recipients = await weeklyEmailRepository.listRecipientIds(
        organization.id,
        weekStart,
        // One more than there is room for tells whether the organization is done.
        EMAILS_PER_TICK - attempts + 1
      )
      const { subject, ...content } = report
      for (const userId of recipients) {
        // The rest of this organization is found again by the next run.
        if (attempts >= EMAILS_PER_TICK) return sent
        if (attempts > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
        if (!mayContinueBackgroundWork()) return sent
        const token = createUnsubscribeToken(userId)
        if (!token) return sent

        const recipient = await weeklyEmailRepository.claim(
          organization.id,
          userId,
          weekStart,
          maxPerWeek(),
          backgroundFence()
        )
        if (recipient === 'limit_reached') {
          week.finished = true
          console.warn(
            `[weekly-email] Reached the limit of ${maxPerWeek()} summaries a week; the others come first next week`
          )
          return sent
        }
        if (!recipient) continue
        attempts += 1
        const outcome = await send({
          ...content,
          to: recipient.email,
          subject,
          unsubscribeUrl: `${env.APP_BASE_URL.replace(/\/+$/, '')}/api/email/unsubscribe?token=${token}`,
        })
        if (outcome === 'rate_limited' || outcome === 'quota_exceeded') {
          await weeklyEmailRepository.release(organization.id, userId, weekStart)
          // What is left of a quota belongs to alerts, so this week ends here.
          if (outcome === 'quota_exceeded') {
            week.finished = true
            console.error('[weekly-email] Email quota used up; no more summaries this week')
          } else {
            const pause = FIRST_RATE_LIMIT_PAUSE_MS * 2 ** week.rateLimited
            week.pausedUntil = now + Math.min(pause, LONGEST_RATE_LIMIT_PAUSE_MS)
            week.rateLimited += 1
          }
          return sent
        }
        await weeklyEmailRepository.finish(organization.id, userId, weekStart, outcome)
        if (outcome === 'failed') {
          week.pausedUntil = now + PAUSE_AFTER_FAILURE_MS
          return sent
        }
        week.rateLimited = 0
        sent += 1
      }
    }
    week.afterTurn = organization.turn
  }
  if (organizations.length < ORGANIZATIONS_PER_TICK) week.finished = true
  return sent
}

export const __weeklyEmailTestUtils = {
  /** What a restart does. */
  reset: () => {
    progress = null
    stopWeeklyEmail()
  },
}
