import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents } from '@durabull/analytics/events'
import { Github, Star, X } from 'lucide-react'
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react'
import { planStatus } from '@/components/billing/plan-status'
import { Button } from '@/components/ui/button'
import { useAppVersionCheck } from '@/hooks/use-app-version-check'
import { useEntitlement } from '@/hooks/use-entitlement'
import { useGitHubStars } from '@/hooks/use-github-stars'
import {
  formatStarCount,
  GITHUB_REPO_URL,
  getStarPromptSnapshot,
  markStarred,
  recordActiveDay,
  STAR_PROMPT_DELAY_MS,
  shouldShowStarPrompt,
  snoozeStarPrompt,
  subscribeStarPrompt,
  updateStarPromptState,
} from '@/lib/github-star'

/** Someone clicked through to the repository, from the card or the sidebar. */
function recordStarClick(source: 'prompt' | 'sidebar') {
  trackEvent(AnalyticsEvents.GITHUB_STAR_CLICKED, { source })
  updateStarPromptState(Date.now(), markStarred)
}

/** "Maybe later" (or close): wait a while, or stop for good after the last snooze. */
function snoozeFromPrompt() {
  const now = Date.now()
  const next = updateStarPromptState(now, (current) => snoozeStarPrompt(current, now))
  trackEvent(AnalyticsEvents.GITHUB_STAR_PROMPT_DISMISSED, {
    snoozes: next.snoozes,
    final: next.done === 'declined',
  })
}

/**
 * A once-in-a-while card asking engaged users to star the repository. It
 * counts each day of use (on load and whenever the tab returns to the
 * foreground, since dashboards stay open for days), waits until someone has
 * returned on a few different days, then appears partway into a session.
 */
export function GitHubStarPrompt({ delayMs = STAR_PROMPT_DELAY_MS }: { delayMs?: number }) {
  const saved = useSyncExternalStore(subscribeStarPrompt, getStarPromptSnapshot)
  const [askedAt, setAskedAt] = useState<number | null>(null)
  const { updateRequired } = useAppVersionCheck()
  const { plan } = useEntitlement()
  const stars = formatStarCount(useGitHubStars())

  // Step aside for notices that matter more: the update card shares this
  // corner, and nobody should be asked for a star during a billing problem.
  const blocked = updateRequired || (plan !== null && planStatus(plan) !== null)

  // When the delay is up, ask only if the saved state (which another tab or
  // the sidebar link may have changed) still allows it and nothing more
  // important is showing; otherwise wait for a later check-in.
  const onDue = useEffectEvent(() => {
    if (askedAt !== null) return
    const now = Date.now()
    const latest = getStarPromptSnapshot()
    if (blocked || !latest || !shouldShowStarPrompt(latest, now)) return
    trackEvent(AnalyticsEvents.GITHUB_STAR_PROMPT_SHOWN)
    setAskedAt(now)
  })

  useEffect(() => {
    let timer: number | undefined
    const checkIn = () => {
      const now = Date.now()
      const state = updateStarPromptState(now, (current) => recordActiveDay(current, now))
      if (timer !== undefined || !shouldShowStarPrompt(state, now)) return
      timer = window.setTimeout(() => {
        timer = undefined
        onDue()
      }, delayMs)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') checkIn()
    }

    checkIn()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.clearTimeout(timer)
    }
  }, [delayMs])

  // Starring or snoozing anywhere (this card, the sidebar, another tab) saves
  // a state that no longer qualifies, which closes the card.
  const visible =
    askedAt !== null && !blocked && saved !== null && shouldShowStarPrompt(saved, askedAt)
  if (!visible) return null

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
          onClick={snoozeFromPrompt}
          aria-label="Close"
          className="-mt-1 -mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="mt-4 flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={snoozeFromPrompt}>
          Maybe later
        </Button>
        <Button size="sm" asChild>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noreferrer"
            onClick={() => recordStarClick('prompt')}
          >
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
      onClick={() => recordStarClick('sidebar')}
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
