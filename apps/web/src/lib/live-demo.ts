import { fetchApi } from '@/lib/api'

/**
 * The live demo is the real dashboard on a hostname of its own, where every visitor borrows an
 * account (docs/adr/0004). The one in `@/lib/demo` runs in the browser alone and is what a visitor
 * gets when no account is free.
 */
export interface LiveDemoConfig {
  /** When the visit is over at the latest, or null without one. */
  endsAt: number | null
  /** It also ends after this long without anybody at the page. */
  idleMinutes: number
  /** The dashboard for customers, for signing up. */
  appUrl?: string
}

let isOpening = false

/** While this is true, "the demo has ended" is no news: the next one is on its way. */
export const isOpeningLiveDemo = () => isOpening

/** Ends the current visit, if any, and returns the address of a new one, which has to be opened. */
export async function openLiveDemo(): Promise<string> {
  isOpening = true
  try {
    const { url } = await fetchApi<{ url: string }>('/api/demo/restart', { method: 'POST' })
    return url
  } catch (error) {
    isOpening = false
    throw error
  }
}

/** Requests of an open page do not count as somebody being there, so the page has to say it. */
export async function keepLiveDemo(): Promise<void> {
  await fetchApi('/api/demo/seen', { method: 'POST' })
}

export interface LiveDemoAgent {
  url: string
  token: string
}

export function connectLiveDemoAgent(): Promise<LiveDemoAgent> {
  return fetchApi<LiveDemoAgent>('/api/demo/agent', { method: 'POST' })
}

export function formatTimeLeft(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'less than a minute left'
  const hours = Math.floor(minutes / 60)
  return `${hours > 0 ? `${hours} h ` : ''}${minutes % 60} min left`
}
