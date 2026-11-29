import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents } from '@durabull/analytics/events'
import { Github, Star, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { planStatus } from '@/components/billing/plan-status'
import { Button } from '@/components/ui/button'
import { useAppVersionCheck } from '@/hooks/use-app-version-check'
import { useEntitlement } from '@/hooks/use-entitlement'
import { useGitHubStars } from '@/hooks/use-github-stars'
import {
  GITHUB_REPO_URL,
  initialStarPromptState,
  markStarred,
  readStarPromptState,
  recordActiveDay,
  type StarPromptState,
  shouldShowStarPrompt,
  snoozeStarPrompt,
  writeStarPromptState,
} from '@/lib/github-star'
import { formatCompactNumber } from '@/lib/utils'

/** Wait into the session so the ask never greets someone on page load. */
export const STAR_PROMPT_DELAY_MS = 45_000

/** Below this a star count reads as "nobody uses this", so it's left out. */
export const STAR_COUNT_DISPLAY_MIN = 100

export function formatStarCount(stars: number | null): string | null {
  if (stars === null || stars < STAR_COUNT_DISPLAY_MIN) return null
  return formatCompactNumber(stars)
}

/**
 * A once-in-a-while card asking engaged users to star the repository. It
 * records each day of use, waits until someone has returned on a few
 * different days, then appears partway into a session.
 */
export function GitHubStarPrompt({ delayMs = STAR_PROMPT_DELAY_MS }: { delayMs?: number }) {
  const [state, setState] = useState<StarPromptState | null>(null)
  const [due, setDue] = useState(false)
  const { updateRequired } = useAppVersionCheck()
  const { plan } = useEntitlement()
  const stars = formatStarCount(useGitHubStars())

  useEffect(() => {
    const now = Date.now()
    const stored = readStarPromptState()
    const next = stored ? recordActiveDay(stored, now) : initialStarPromptState(now)
    if (next !== stored) writeStarPromptState(next)
    setState(next)
    if (!shouldShowStarPrompt(next, now)) return

    const timer = window.setTimeout(() => setDue(true), delayMs)
    return () => window.clearTimeout(timer)
  }, [delayMs])

  // Step aside for notices that matter more: the update card shares this
  // corner, and nobody should be asked for a star during a billing problem.
  const blocked = updateRequired || (plan !== null && planStatus(plan) !== null)
  const visible = due && !blocked

  useEffect(() => {
    if (visible) trackEvent(AnalyticsEvents.GITHUB_STAR_PROMPT_SHOWN)
  }, [visible])

  if (!visible || !state) return null

  const finish = (next: StarPromptState) => {
    writeStarPromptState(next)
    setState(next)
    setDue(false)
  }

  const handleStar = () => {
    trackEvent(AnalyticsEvents.GITHUB_STAR_CLICKED, { source: 'prompt' })
    finish(markStarred(state))
  }

  const handleLater = () => {
    const next = snoozeStarPrompt(state, Date.now())
    trackEvent(AnalyticsEvents.GITHUB_STAR_PROMPT_DISMISSED, {
      snoozes: next.snoozes,
      final: next.done === 'declined',
    })
    finish(next)
  }

  return (
    <aside
      aria-labelledby="github-star-prompt-title"
      data-testid="github-star-prompt"
      className="animate-slide-in-up fixed right-4 bottom-4 z-40 w-[calc(100vw-2rem)] max-w-[22rem] rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg"
    >
      <div className="flex items-start gap-3">
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-status-warning/15 text-status-warning ring-1 ring-status-warning/20 ring-inset"
          aria-hidden="true"
        >
          <Star className="h-[18px] w-[18px] fill-current" />
        </span>
        <div className="min-w-0 flex-1 pt-px">
          <p id="github-star-prompt-title" className="text-sm font-semibold leading-5">
            Enjoying Durabull?
          </p>
          <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
            Durabull is open source. A star on GitHub helps other teams find it and keeps the
            project moving.
          </p>
        </div>
        <button
          type="button"
          onClick={handleLater}
          aria-label="Close"
          className="-mt-1 -mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={handleLater}>
          Maybe later
        </Button>
        <Button size="sm" asChild>
          <a href={GITHUB_REPO_URL} target="_blank" rel="noreferrer" onClick={handleStar}>
            <Github className="h-3.5 w-3.5" aria-hidden="true" />
            Star on GitHub
            {stars ? (
              <span className="-mr-1 flex items-center gap-1 rounded bg-primary-foreground/15 px-1.5 py-px text-[11px] font-semibold tabular-nums">
                <Star className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                {stars}
              </span>
            ) : null}
          </a>
        </Button>
      </div>
    </aside>
  )
}

/**
 * The always-available path to the repository, in the sidebar footer. Most
 * stars come from people who go looking, so this matters as much as the card.
 */
export function GitHubStarLink() {
  const stars = formatStarCount(useGitHubStars())

  return (
    <a
      href={GITHUB_REPO_URL}
      target="_blank"
      rel="noreferrer"
      onClick={() => trackEvent(AnalyticsEvents.GITHUB_STAR_CLICKED, { source: 'sidebar' })}
      className="group flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      <Github
        className="h-4 w-4 shrink-0 text-faint transition-colors group-hover:text-muted-foreground"
        aria-hidden="true"
      />
      <span className="flex-1 truncate">Star on GitHub</span>
      <span className="flex items-center gap-1 text-[11px] tabular-nums text-faint">
        <Star
          className="h-3.5 w-3.5 transition-colors group-hover:fill-status-warning group-hover:text-status-warning"
          aria-hidden="true"
        />
        {stars}
      </span>
    </a>
  )
}
