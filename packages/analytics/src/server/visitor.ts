export interface PosthogVisitor {
  distinctId: string
  sessionId: string | null
}

/** Longer ones are refused by PostHog, and nobody's browser makes them. */
const MAX_ID_LENGTH = 200

/** As posthog-js names it. All subdomains share it, because the site and the app ask for that. */
export function posthogCookieName(posthogKey: string): string {
  const token = posthogKey.replace(/\+/g, 'PL').replace(/\//g, 'SL').replace(/=/g, 'EQ')
  return `ph_${token}_posthog`
}

const readId = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= MAX_ID_LENGTH && /^[\x21-\x7e]+$/.test(value)
    ? value
    : null

/**
 * Who PostHog takes this browser for, from the decoded value of its cookie.
 *
 * The browser can claim anything here, as it can to PostHog itself, whose key is public. So this is
 * for statistics alone and must never decide what somebody may do.
 */
export function readPosthogVisitor(cookie: string | undefined): PosthogVisitor | null {
  if (!cookie) return null
  try {
    const stored = JSON.parse(cookie) as Record<string, unknown> | null
    const distinctId = readId(stored?.distinct_id)
    if (!stored || !distinctId) return null
    const session = stored.$sesid
    return { distinctId, sessionId: Array.isArray(session) ? readId(session[1]) : null }
  } catch {
    return null
  }
}
