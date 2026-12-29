import {
  type AnalyticsEventName,
  AnalyticsEvents,
  AnalyticsProperties,
} from '@durabull/analytics/events'
import {
  captureVisitorServerEvent,
  posthogCookieName,
  readPosthogVisitor,
} from '@durabull/analytics/server'
import { env } from '@durabull/env'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { TokenBucketStore } from '../middleware/token-bucket'
import type { EndReason } from './accounts'

/** Somebody opening a demo, as far as the statistics are concerned (docs/demo-analytics.md). */
export interface DemoOpening {
  /** The id under which PostHog knows them from the public site, or one for this visit alone. */
  distinctId: string
  sessionId: string | null
  isLinked: boolean
  entry: DemoEntry
}

export type DemoEntry = 'site' | 'demo_page' | 'restart'
export type DemoRefusal =
  | 'unavailable'
  | 'busy'
  | 'same_address'
  | 'too_often'
  | 'pressure'
  | 'full'
  | 'failed'

/**
 * Every event costs money at PostHog, and anybody can cause these. Refusals have a budget of their
 * own, so that somebody who only causes those does not hide the visits.
 */
const BUDGETS = {
  refusals: { capacity: 100, refillPerSecond: 100 / 3600 },
  visits: { capacity: 300, refillPerSecond: 300 / 3600 },
}
const budgets = new TokenBucketStore()
const pending = new Set<Promise<void>>()

/** Resolves when everything recorded so far has been sent, or given up. */
export async function demoAnalyticsSent(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending)
}

export function resetDemoAnalyticsBudgets(): void {
  budgets.clear()
}

export function readOpening(c: Context, entry: DemoEntry): DemoOpening {
  const key = env.POSTHOG_KEY?.trim()
  const visitor = key ? readPosthogVisitor(getCookie(c, posthogCookieName(key))) : null
  return {
    distinctId: visitor?.distinctId ?? crypto.randomUUID(),
    sessionId: visitor?.sessionId ?? null,
    isLinked: visitor !== null,
    entry,
  }
}

/** Never holds up or fails what a visitor does. */
function record(
  event: AnalyticsEventName,
  opening: DemoOpening,
  properties: Record<string, string | number | boolean>,
  budget: keyof typeof BUDGETS = 'visits'
): void {
  if (!budgets.take(budget, BUDGETS[budget]).allowed) return
  const sending = captureVisitorServerEvent({
    event,
    distinctId: opening.distinctId,
    properties: {
      [AnalyticsProperties.SURFACE]: 'demo',
      [AnalyticsProperties.DEMO_KIND]: 'live',
      [AnalyticsProperties.DEMO_ENTRY]: opening.entry,
      [AnalyticsProperties.DEMO_LINKED]: opening.isLinked,
      ...(opening.sessionId ? { $session_id: opening.sessionId } : {}),
      ...properties,
    },
  })
    .catch((error) => console.warn('[demo] Could not record', event, String(error)))
    .finally(() => pending.delete(sending))
  pending.add(sending)
}

export function recordVisitStarted(opening: DemoOpening, accountsInUse: number): void {
  record(AnalyticsEvents.DEMO_VISIT_STARTED, opening, {
    [AnalyticsProperties.DEMO_ACCOUNTS_IN_USE]: accountsInUse,
  })
}

/** They get the demo in the browser instead. */
export function recordVisitRefused(
  opening: DemoOpening,
  reason: DemoRefusal,
  accountsInUse: number
): void {
  record(
    AnalyticsEvents.DEMO_VISIT_REFUSED,
    opening,
    {
      [AnalyticsProperties.DEMO_REASON]: reason,
      [AnalyticsProperties.DEMO_ACCOUNTS_IN_USE]: accountsInUse,
    },
    'refusals'
  )
}

export function recordVisitEnded(
  opening: DemoOpening,
  visit: {
    reason: EndReason
    engagedMs: number
    changes: number
    agent: 'none' | 'offered' | 'used'
  }
): void {
  record(AnalyticsEvents.DEMO_VISIT_ENDED, opening, {
    [AnalyticsProperties.DEMO_REASON]: visit.reason,
    [AnalyticsProperties.DEMO_ENGAGED_MINUTES]: Math.round(visit.engagedMs / 6_000) / 10,
    [AnalyticsProperties.DEMO_CHANGES]: visit.changes,
    [AnalyticsProperties.DEMO_AGENT]: visit.agent,
  })
}
