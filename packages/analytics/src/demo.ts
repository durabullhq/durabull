import type { CaptureResult } from 'posthog-js'
import { AnalyticsEvents, AnalyticsProperties } from './events'
import {
  isKnownDurabullTelemetryEvent,
  normalizeRoutePath,
  PAGEVIEW_EVENT,
  sanitizeTelemetryEvent,
} from './sanitizer'

/** They would make a person or an organization out of an account that is lent to the next visitor. */
const IDENTITY_EVENTS = new Set(['$identify', '$create_alias', '$groupidentify', '$set'])
const DEMO_EVENTS = new Set<string>([
  AnalyticsEvents.DEMO_OPENED,
  AnalyticsEvents.DEMO_SIGNUP_CLICKED,
])
/** These describe customers, and the insights about customers go by them. */
const ABOUT_CUSTOMERS = ['deployment', 'distribution', '$groups']

/** What PostHog adds to every event. Without `token` and `distinct_id` it could not take it. */
const isFromPosthog = (key: string) =>
  key.startsWith('$') || key === 'token' || key === 'distinct_id'

/**
 * `before_send` of PostHog on the demo hostname (docs/demo-analytics.md).
 *
 * The page is the dashboard of customers and reports the same events. Here they become
 * `demo_action`, without what a visitor typed, so that no number about customers changes.
 */
export function toDemoEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event || IDENTITY_EVENTS.has(event.event)) return null
  const { event: name } = event
  let properties: Record<string, unknown> = { ...event.properties }

  if (name === PAGEVIEW_EVENT) {
    properties.path = normalizeRoutePath(properties.path ?? properties.$current_url)
    delete properties.search
  } else if (isKnownDurabullTelemetryEvent(name)) {
    properties = {
      ...Object.fromEntries(Object.entries(properties).filter(([key]) => isFromPosthog(key))),
      ...sanitizeTelemetryEvent(name, properties).properties,
    }
    if (!DEMO_EVENTS.has(name)) properties[AnalyticsProperties.DEMO_ACTION] = name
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
