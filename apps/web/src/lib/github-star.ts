/**
 * Asking people to star Durabull on GitHub.
 *
 * GitHub only lets a person star a repository themselves: starring through the
 * API needs a token with write access to all of their public repositories,
 * which is a far bigger ask than the star. So the prompt sends people to the
 * repository page, and the work here is choosing when to ask: after someone
 * has come back on a few different days, never in their first session, and at
 * most twice.
 */

import { formatCompactNumber } from '@/lib/utils'

export const GITHUB_REPO = 'durabullhq/durabull'
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO}`

const DAY_MS = 24 * 60 * 60 * 1000

/** Distinct days someone must have used Durabull before we ask. */
export const STAR_PROMPT_MIN_ACTIVE_DAYS = 3
/** And at least this long since we first saw them. */
export const STAR_PROMPT_MIN_AGE_MS = 2 * DAY_MS
/** "Maybe later" waits this long before asking again. */
export const STAR_PROMPT_SNOOZE_MS = 21 * DAY_MS
/** After this many "Maybe later"s we stop asking. */
export const STAR_PROMPT_MAX_SNOOZES = 2

export const STAR_PROMPT_STORAGE_KEY = 'durabull:github-star-prompt'

/** Wait into the session so the ask never greets someone on page load. */
export const STAR_PROMPT_DELAY_MS = 45_000

/** Below this a star count reads as "nobody uses this", so it's left out. */
export const STAR_COUNT_DISPLAY_MIN = 100

export function formatStarCount(stars: number | null): string | null {
  if (stars === null || stars < STAR_COUNT_DISPLAY_MIN) return null
  return formatCompactNumber(stars)
}

export interface StarPromptState {
  firstSeenAt: number
  /** UTC date (YYYY-MM-DD) of the most recent visit. */
  lastActiveDay: string
  activeDays: number
  snoozedUntil: number | null
  snoozes: number
  /** Set once the person clicked through to star, or ran out of snoozes. */
  done: 'starred' | 'declined' | null
}

function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

export function initialStarPromptState(now: number): StarPromptState {
  return {
    firstSeenAt: now,
    lastActiveDay: dayKey(now),
    activeDays: 1,
    snoozedUntil: null,
    snoozes: 0,
    done: null,
  }
}

/** Counts today as an active day, once. Returns the same object when nothing changed. */
export function recordActiveDay(state: StarPromptState, now: number): StarPromptState {
  const today = dayKey(now)
  if (state.lastActiveDay === today) return state
  return { ...state, lastActiveDay: today, activeDays: state.activeDays + 1 }
}

export function shouldShowStarPrompt(state: StarPromptState, now: number): boolean {
  if (state.done) return false
  if (state.activeDays < STAR_PROMPT_MIN_ACTIVE_DAYS) return false
  if (now - state.firstSeenAt < STAR_PROMPT_MIN_AGE_MS) return false
  return state.snoozedUntil === null || now >= state.snoozedUntil
}

export function snoozeStarPrompt(state: StarPromptState, now: number): StarPromptState {
  const snoozes = state.snoozes + 1
  return {
    ...state,
    snoozes,
    snoozedUntil: now + STAR_PROMPT_SNOOZE_MS,
    done: snoozes >= STAR_PROMPT_MAX_SNOOZES ? 'declined' : state.done,
  }
}

export function markStarred(state: StarPromptState): StarPromptState {
  return { ...state, done: 'starred' }
}

function isStarPromptState(value: unknown): value is StarPromptState {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.firstSeenAt === 'number' &&
    typeof v.lastActiveDay === 'string' &&
    typeof v.activeDays === 'number' &&
    (v.snoozedUntil === null || typeof v.snoozedUntil === 'number') &&
    typeof v.snoozes === 'number' &&
    (v.done === null || v.done === 'starred' || v.done === 'declined')
  )
}

export function readStarPromptState(): StarPromptState | null {
  try {
    const raw = window.localStorage.getItem(STAR_PROMPT_STORAGE_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    return isStarPromptState(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function writeStarPromptState(state: StarPromptState): void {
  try {
    window.localStorage.setItem(STAR_PROMPT_STORAGE_KEY, JSON.stringify(state))
  } catch {
    // The prompt is a convenience; without storage it simply never qualifies.
  }
}
