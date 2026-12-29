import type { CaptureResult } from 'posthog-js'
import { AnalyticsEvents, AnalyticsProperties } from './events'
import {
  isKnownDurabullTelemetryEvent,
  normalizeRoutePath,
  PAGEVIEW_EVENT,
  sanitizeTelemetryEvent,
} from './sanitizer'

/**
 * All that PostHog may send by itself. Its events about clicks and recordings contain the text of
 * the page, and with it what a visitor typed. Those about identity would make a person or an
 * organization out of an account that is lent to the next visitor.
 */
const POSTHOG_EVENTS = new Set([PAGEVIEW_EVENT, '$pageleave', '$exception'])
const DEMO_EVENTS = new Set<string>([
  AnalyticsEvents.DEMO_OPENED,
  AnalyticsEvents.DEMO_SIGNUP_CLICKED,
])
/** These describe customers, and the insights about customers go by them. */
const ABOUT_CUSTOMERS = ['deployment', 'distribution', '$groups']

/** What PostHog adds to every event. Without `token` and `distinct_id` it could not take it. */
const isFromPosthog = (key: string) =>
  key.startsWith('$') || key === 'token' || key === 'distinct_id'

/** Queue filters are part of the address, and ids of jobs and schedules part of the path. */
function withoutTyped(key: string, value: unknown, demoHost: unknown): unknown {
  if (key.endsWith('pathname')) return normalizeRoutePath(value)
  if (typeof value !== 'string' || !/^https?:/i.test(value)) return value
  if (!URL.canParse(value)) return undefined
  const { origin, host, pathname } = new URL(value)
  return `${origin}${host === demoHost ? normalizeRoutePath(pathname) : pathname}`
}

/** The type and the place of an error are enough. Its message can quote a name. */
function withoutMessages(exceptions: unknown): unknown {
  if (!Array.isArray(exceptions)) return undefined
  return exceptions.map((exception) => ({ ...exception, value: '' }))
}

/**
 * `before_send` of PostHog on the demo hostname (docs/demo-analytics.md).
 *
 * The page is the dashboard of customers and reports the same events. Here they become
 * `demo_action`, without what a visitor typed, so that no number about customers changes.
 */
export function toDemoEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null
  const { event: name } = event
  const isProductEvent = name !== PAGEVIEW_EVENT && isKnownDurabullTelemetryEvent(name)
  if (!isProductEvent && !POSTHOG_EVENTS.has(name)) return null
  const all: Record<string, unknown> = { ...event.properties }
  let properties = Object.fromEntries(
    Object.entries(all)
      .filter(([key]) => isFromPosthog(key))
      .map(([key, value]) => [key, withoutTyped(key, value, all.$host)])
  )

  if (name === PAGEVIEW_EVENT) {
    properties.path = normalizeRoutePath(all.path ?? all.$current_url)
  } else if (isProductEvent) {
    properties = { ...properties, ...sanitizeTelemetryEvent(name, all).properties }
    if (!DEMO_EVENTS.has(name)) properties[AnalyticsProperties.DEMO_ACTION] = name
  }
  if (name === '$exception') {
    properties.$exception_list = withoutMessages(all.$exception_list)
    delete properties.$exception_message
    delete properties.$exception_values
  }
  for (const key of ABOUT_CUSTOMERS) delete properties[key]
  properties[AnalyticsProperties.SURFACE] = 'demo'

  const isAction = AnalyticsProperties.DEMO_ACTION in properties
  return {
    ...event,
    event: isAction ? AnalyticsEvents.DEMO_ACTION : name,
    properties: properties as CaptureResult['properties'],
    $set: undefined,
    $set_once: undefined,
  }
}
