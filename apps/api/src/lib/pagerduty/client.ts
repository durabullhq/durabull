import type { PagerDutyRegion } from '@durabull/dal'

/**
 * PagerDuty Events API v2 (https://docs.pagerduty.com/developer/send-alert-event).
 * The hosts are fixed per service region: customers choose a region, never a URL.
 */
export const PAGERDUTY_ENQUEUE_URLS: Record<PagerDutyRegion, string> = {
  us: 'https://events.pagerduty.com/v2/enqueue',
  eu: 'https://events.eu.pagerduty.com/v2/enqueue',
}

export const PAGERDUTY_TIMEOUT_MS = 10_000
/** PagerDuty asks for "a backoff of a few minutes" after HTTP 429. */
const RATE_LIMIT_BACKOFF_MS = 2 * 60_000
const RATE_LIMIT_BACKOFF_MAX_MS = 60 * 60_000
const MAX_ERROR_DETAIL_LENGTH = 300

export type PagerDutySeverity = 'critical' | 'error' | 'warning' | 'info'

export interface PagerDutyTarget {
  region: PagerDutyRegion
  routingKey: string
}

export interface PagerDutyTriggerEvent {
  event_action: 'trigger'
  dedup_key: string
  client: string
  client_url: string
  links: Array<{ href: string; text: string }>
  payload: {
    summary: string
    source: string
    severity: PagerDutySeverity
    timestamp: string
    component?: string
    group?: string
    class?: string
    custom_details: Record<string, string | number | boolean>
  }
}

export interface PagerDutyResolveEvent {
  event_action: 'resolve'
  dedup_key: string
}

export type PagerDutyEvent = PagerDutyTriggerEvent | PagerDutyResolveEvent

/** The message is shown to customers and stored, so it never contains the integration key. */
export class PagerDutyApiError extends Error {
  readonly httpStatus: number | null
  readonly retryable: boolean
  /** PagerDuty may have accepted the event even though this request failed. */
  readonly ambiguous: boolean
  readonly rateLimitResetAt: Date | null

  constructor(
    message: string,
    options: {
      httpStatus?: number | null
      retryable: boolean
      ambiguous?: boolean
      rateLimitResetAt?: Date | null
    }
  ) {
    super(message)
    this.name = 'PagerDutyApiError'
    this.httpStatus = options.httpStatus ?? null
    this.retryable = options.retryable
    this.ambiguous = options.ambiguous ?? false
    this.rateLimitResetAt = options.rateLimitResetAt ?? null
  }
}

export async function sendPagerDutyEvent(
  target: PagerDutyTarget,
  event: PagerDutyEvent,
  options: { timeoutMs?: number } = {}
): Promise<{ httpStatus: number; durationMs: number }> {
  const timeoutMs = options.timeoutMs ?? PAGERDUTY_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)
  const startedAt = Date.now()

  let response: Response
  let body: string
  try {
    response = await fetch(PAGERDUTY_ENQUEUE_URLS[target.region], {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Durabull-Alerts/1.0' },
      body: JSON.stringify({ routing_key: target.routingKey, ...event }),
      // Never carry the key to another host.
      redirect: 'manual',
      signal,
    })
    body = await response.text()
  } catch {
    throw new PagerDutyApiError(
      signal.aborted
        ? `PagerDuty did not answer within ${timeoutMs / 1000} seconds.`
        : 'Could not reach PagerDuty.',
      { retryable: true, ambiguous: true }
    )
  }

  const { status } = response
  if (response.ok) return { httpStatus: status, durationMs: Date.now() - startedAt }

  if (status === 429) {
    throw new PagerDutyApiError('PagerDuty is limiting requests for this integration (HTTP 429).', {
      httpStatus: status,
      retryable: true,
      rateLimitResetAt: rateLimitResetAt(response.headers.get('retry-after')),
    })
  }
  if (status === 408 || status >= 500) {
    throw new PagerDutyApiError(`PagerDuty is having problems (HTTP ${status}).`, {
      httpStatus: status,
      retryable: true,
      ambiguous: true,
    })
  }
  const detail = errorDetail(body, target.routingKey)
  throw new PagerDutyApiError(
    `PagerDuty rejected the event (HTTP ${status})${detail ? `: ${detail}` : '.'} Check the integration key and service region of this destination.`,
    { httpStatus: status, retryable: false }
  )
}

function rateLimitResetAt(retryAfter: string | null): Date {
  // Seconds or an HTTP date.
  const seconds = Number(retryAfter)
  const requested = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(retryAfter ?? '') - Date.now() || 0
  return new Date(
    Date.now() + Math.min(RATE_LIMIT_BACKOFF_MAX_MS, Math.max(RATE_LIMIT_BACKOFF_MS, requested))
  )
}

function errorDetail(body: string, routingKey: string): string {
  let parts: string[] = []
  try {
    const parsed = JSON.parse(body) as { message?: unknown; errors?: unknown } | null
    parts = [parsed?.message, ...(Array.isArray(parsed?.errors) ? parsed.errors : [])].filter(
      (part): part is string => typeof part === 'string' && part.trim().length > 0
    )
  } catch {
    // Not JSON: the status alone has to do, an HTML error page helps nobody.
  }
  const text = parts
    .map((part) => part.trim().replace(/\.+$/, ''))
    .join(' – ')
    .replaceAll(routingKey, '[integration key]')
    .slice(0, MAX_ERROR_DETAIL_LENGTH)
  return text ? `${text}.` : ''
}
