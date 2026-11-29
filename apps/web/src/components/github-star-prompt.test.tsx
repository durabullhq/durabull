import { AnalyticsEvents } from '@durabull/analytics/events'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STAR_PROMPT_STORAGE_KEY, type StarPromptState } from '@/lib/github-star'
import { GitHubStarLink, GitHubStarPrompt } from './github-star-prompt'

const mocks = vi.hoisted(() => ({
  trackEvent: vi.fn(),
  updateRequired: false,
  planStatus: null as object | null,
}))

vi.mock('@durabull/analytics/browser', () => ({ trackEvent: mocks.trackEvent }))
vi.mock('@/hooks/use-app-version-check', () => ({
  useAppVersionCheck: () => ({ updateRequired: mocks.updateRequired }),
}))
vi.mock('@/hooks/use-entitlement', () => ({ useEntitlement: () => ({ plan: {} }) }))
vi.mock('@/components/billing/plan-status', () => ({ planStatus: () => mocks.planStatus }))
vi.mock('@/hooks/use-github-stars', () => ({ useGitHubStars: () => 1234 }))

const DAY = 24 * 60 * 60 * 1000

function seed(overrides: Partial<StarPromptState> = {}) {
  const state: StarPromptState = {
    firstSeenAt: Date.now() - 5 * DAY,
    lastActiveDay: '2000-01-01',
    activeDays: 2,
    snoozedUntil: null,
    snoozes: 0,
    done: null,
    ...overrides,
  }
  window.localStorage.setItem(STAR_PROMPT_STORAGE_KEY, JSON.stringify(state))
}

function stored(): StarPromptState {
  return JSON.parse(window.localStorage.getItem(STAR_PROMPT_STORAGE_KEY) ?? 'null')
}

function renderPrompt() {
  render(<GitHubStarPrompt delayMs={10} />)
  act(() => vi.advanceTimersByTime(20))
}

const prompt = () => screen.queryByTestId('github-star-prompt')

describe('GitHubStarPrompt', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.localStorage.clear()
    mocks.trackEvent.mockReset()
    mocks.updateRequired = false
    mocks.planStatus = null
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('stays hidden for a new user and starts tracking them', () => {
    renderPrompt()
    expect(prompt()).not.toBeInTheDocument()
    expect(stored().activeDays).toBe(1)
  })

  it('waits for the delay before appearing', () => {
    seed()
    render(<GitHubStarPrompt delayMs={10} />)
    expect(prompt()).not.toBeInTheDocument()
    act(() => vi.advanceTimersByTime(20))
    expect(prompt()).toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvents.GITHUB_STAR_PROMPT_SHOWN)
  })

  it('links to the repository with the star count and stops asking once clicked', () => {
    seed()
    renderPrompt()

    const link = screen.getByRole('link', { name: /star on github/i })
    expect(link).toHaveAttribute('href', 'https://github.com/durabullhq/durabull')
    expect(link).toHaveTextContent('1.2k')

    act(() => link.click())
    expect(stored().done).toBe('starred')
    expect(prompt()).not.toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvents.GITHUB_STAR_CLICKED, {
      source: 'prompt',
    })
  })

  it('snoozes on maybe later', () => {
    seed()
    renderPrompt()
    act(() => screen.getByRole('button', { name: /maybe later/i }).click())
    expect(stored().snoozedUntil).toBeGreaterThan(Date.now())
    expect(prompt()).not.toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvents.GITHUB_STAR_PROMPT_DISMISSED, {
      snoozes: 1,
      final: false,
    })
  })

  it('treats closing as maybe later, and the last snooze as final', () => {
    seed({ snoozes: 1 })
    renderPrompt()
    act(() => screen.getByRole('button', { name: /close/i }).click())
    expect(stored().done).toBe('declined')
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvents.GITHUB_STAR_PROMPT_DISMISSED, {
      snoozes: 2,
      final: true,
    })
  })

  it('yields to the update banner', () => {
    seed()
    mocks.updateRequired = true
    renderPrompt()
    expect(prompt()).not.toBeInTheDocument()
  })

  it('stays out of the way during a billing problem', () => {
    seed()
    mocks.planStatus = { id: 'payment-grace' }
    renderPrompt()
    expect(prompt()).not.toBeInTheDocument()
  })

  it('closes and stops asking when the sidebar link is used', () => {
    seed()
    render(
      <>
        <GitHubStarLink />
        <GitHubStarPrompt delayMs={10} />
      </>
    )
    act(() => vi.advanceTimersByTime(20))
    expect(prompt()).toBeInTheDocument()

    const sidebarLink = screen
      .getAllByRole('link', { name: /star on github/i })
      .find((link) => !prompt()?.contains(link))
    act(() => sidebarLink?.click())

    expect(stored().done).toBe('starred')
    expect(prompt()).not.toBeInTheDocument()
    expect(mocks.trackEvent).toHaveBeenCalledWith(AnalyticsEvents.GITHUB_STAR_CLICKED, {
      source: 'sidebar',
    })
  })

  it('closes when another tab stars', () => {
    seed()
    renderPrompt()
    expect(prompt()).toBeInTheDocument()

    act(() => {
      seed({ done: 'starred' })
      window.dispatchEvent(new StorageEvent('storage', { key: STAR_PROMPT_STORAGE_KEY }))
    })
    expect(prompt()).not.toBeInTheDocument()
  })

  it('does not undo a star saved by another tab when dismissed', () => {
    seed()
    renderPrompt()
    const dismiss = screen.getByRole('button', { name: /maybe later/i })
    // Another tab stars without this tab hearing about it yet.
    seed({ done: 'starred' })
    act(() => dismiss.click())
    expect(stored().done).toBe('starred')
  })

  it('counts a new day when a long-open tab returns to the foreground', () => {
    vi.setSystemTime(new Date('2026-03-10T12:00:00Z'))
    seed({ lastActiveDay: '2026-03-10', activeDays: 2 })
    renderPrompt()
    expect(prompt()).not.toBeInTheDocument()

    vi.setSystemTime(new Date('2026-03-11T09:00:00Z'))
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    expect(stored().activeDays).toBe(3)
    act(() => vi.advanceTimersByTime(20))
    expect(prompt()).toBeInTheDocument()
  })
})
