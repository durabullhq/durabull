import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents, AnalyticsProperties } from '@durabull/analytics/events'
import { useMutation } from '@tanstack/react-query'
import { Navigate, useLocation } from '@tanstack/react-router'
import { ArrowRight, Bot, FlaskConical, Loader2, type LucideIcon, RotateCcw } from 'lucide-react'
import { type ComponentProps, type CSSProperties, type ReactNode, useEffect, useState } from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyButton } from '@/components/settings/settings-layout'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useAuth } from '@/hooks/use-auth'
import {
  connectLiveDemoAgent,
  formatTimeLeft,
  keepLiveDemo,
  type LiveDemoAgent,
  type LiveDemoConfig,
  openLiveDemo,
} from '@/lib/live-demo'

const KEEP_EVERY_MS = 60_000

/** Pages about accounts, which a visitor does not have. */
const isAccountPage = (pathname: string) =>
  /^\/(login|signup|auth-error|consent|setup-organization|invite|slack)(\/|$)/.test(pathname)

/** Whether the demo leads to signups is what decides about keeping it. */
function SignUpLink({
  demo,
  placement,
  ...props
}: ComponentProps<'a'> & {
  demo: LiveDemoConfig
  placement: 'banner' | 'start' | 'ended'
}) {
  return (
    <a
      {...props}
      href={`${demo.appUrl ?? ''}/signup`}
      onClick={() =>
        trackEvent(AnalyticsEvents.DEMO_SIGNUP_CLICKED, {
          [AnalyticsProperties.DEMO_PLACEMENT]: placement,
        })
      }
    />
  )
}

/** Around the whole dashboard on the demo's hostname, and nowhere else. */
export function LiveDemo({ demo, children }: { demo: LiveDemoConfig; children: ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth()
  const { pathname, searchStr } = useLocation()

  if (isLoading) return <div className="min-h-screen bg-background" />
  if (!isAuthenticated) {
    const isFirstVisit = pathname === '/' && !searchStr.includes('demo=ended')
    return <LiveDemoStart demo={demo} ended={!isFirstVisit} />
  }
  if (isAccountPage(pathname)) return <Navigate to="/" replace />
  return (
    <div
      className="flex h-screen flex-col bg-background"
      style={{ '--app-height': '100%' } as CSSProperties}
    >
      <LiveDemoBanner demo={demo} />
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </div>
  )
}

function useOpenLiveDemo() {
  return useMutation({
    mutationFn: openLiveDemo,
    // A new page, so that nothing of the previous account stays in memory.
    onSuccess: (url) => window.location.assign(url),
  })
}

/** Without a visit there is nothing to show, and signing in is not possible here. */
export function LiveDemoStart({ demo, ended }: { demo: LiveDemoConfig; ended: boolean }) {
  const start = useOpenLiveDemo()
  // The next page is loading by then.
  const isStarting = start.isPending || start.isSuccess
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-4">
      <EmptyState
        icon={FlaskConical}
        title={ended ? 'This demo has ended' : 'Try Durabull with live jobs'}
        description={
          <>
            {ended
              ? `A demo lasts two hours, or until nobody has used it for ${demo.idleMinutes} minutes. Everything in it has been deleted.`
              : 'You get a made-up shop with running queues, all to yourself. Pause, retry and break what you like: it is deleted afterwards.'}
            {start.isError ? (
              <span role="alert" className="mt-2 block text-status-danger">
                {start.error.message}
              </span>
            ) : null}
          </>
        }
        actions={
          <>
            <Button onClick={() => start.mutate()} disabled={isStarting}>
              {isStarting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {ended ? 'Start a new demo' : 'Start the demo'}
            </Button>
            <Button asChild variant="outline">
              <SignUpLink demo={demo} placement={ended ? 'ended' : 'start'}>
                Create a free account
              </SignUpLink>
            </Button>
          </>
        }
      />
    </main>
  )
}

export function LiveDemoBanner({ demo }: { demo: LiveDemoConfig }) {
  const [isAgentOpen, setIsAgentOpen] = useState(false)
  const [isConfirmOpen, setIsConfirmOpen] = useState(false)
  const agent = useMutation({ mutationFn: connectLiveDemoAgent })
  const restart = useOpenLiveDemo()
  const isRestarting = restart.isPending || restart.isSuccess
  const timeLeft = useTimeLeft(demo.endsAt)
  useKeepLiveDemo()

  return (
    <section
      aria-label="Demo"
      data-testid="live-demo-banner"
      className="flex shrink-0 items-center gap-2 border-b border-status-warning/40 bg-status-warning/10 px-4 py-1.5 text-[13px] text-foreground md:px-5"
    >
      <p className="flex min-w-0 flex-1 items-center gap-2">
        <FlaskConical className="h-4 w-4 shrink-0 text-status-warning" aria-hidden />
        <span className="shrink-0 font-semibold">Live demo</span>
        <span className="hidden min-w-0 truncate text-muted-foreground lg:inline">
          Real jobs in a made-up shop. Alerts are not sent.
        </span>
        {timeLeft ? (
          <span className="hidden shrink-0 text-muted-foreground tabular-nums sm:inline">
            {timeLeft}
          </span>
        ) : null}
      </p>
      <BannerButton
        icon={Bot}
        label="Connect your agent"
        onClick={() => {
          setIsAgentOpen(true)
          agent.mutate()
        }}
      />
      <BannerButton icon={RotateCcw} label="Start over" onClick={() => setIsConfirmOpen(true)} />
      <Button asChild size="xs">
        <SignUpLink demo={demo} placement="banner">
          Create a free account
          <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </SignUpLink>
      </Button>
      <LiveDemoAgentDialog
        open={isAgentOpen}
        onOpenChange={setIsAgentOpen}
        agent={agent.data}
        error={agent.error}
      />
      <ConfirmDialog
        open={isConfirmOpen}
        onOpenChange={setIsConfirmOpen}
        title="Start over?"
        description={
          <>
            Everything you changed in this demo is deleted, and an agent you connected loses access.
            You get a new shop with two more hours.
            {restart.isError ? (
              <span role="alert" className="mt-2 block text-status-danger">
                {restart.error.message}
              </span>
            ) : null}
          </>
        }
        confirmLabel="Start over"
        destructive
        isConfirming={isRestarting}
        onConfirm={() => restart.mutate()}
      />
    </section>
  )
}

/** Only an icon on a phone, where the tooltip says what it is. */
function BannerButton({
  icon: Icon,
  label,
  onClick,
}: {
  icon: LucideIcon
  label: string
  onClick: () => void
}) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="xs" aria-label={label} onClick={onClick}>
            <Icon className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden sm:inline">{label}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent className="sm:hidden">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function useTimeLeft(endsAt: number | null): string | null {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(timer)
  }, [])
  return endsAt === null ? null : formatTimeLeft(endsAt - now)
}

function useKeepLiveDemo(): void {
  useEffect(() => {
    let lastKept = Date.now()
    const keep = () => {
      if (Date.now() - lastKept < KEEP_EVERY_MS) return
      lastKept = Date.now()
      // If the visit is over, the page's own requests are refused as well and say so.
      keepLiveDemo().catch(() => {})
    }
    window.addEventListener('pointerdown', keep)
    window.addEventListener('keydown', keep)
    return () => {
      window.removeEventListener('pointerdown', keep)
      window.removeEventListener('keydown', keep)
    }
  }, [])
}

export function LiveDemoAgentDialog({
  open,
  onOpenChange,
  agent,
  error,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Missing while the token is being created. */
  agent?: LiveDemoAgent
  error?: Error | null
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect your agent to this demo</DialogTitle>
          <DialogDescription className="text-[13px] leading-5">
            It sees and changes the same queues as you do. The token works for this demo only and
            ends with it.
          </DialogDescription>
        </DialogHeader>
        {agent ? (
          <div className="min-w-0 space-y-4">
            <Snippet
              label="Claude Code"
              value={`claude mcp add --transport http durabull-demo ${agent.url} --header "Authorization: Bearer ${agent.token}"`}
            />
            <Snippet label="Any other MCP client: address" value={agent.url} />
            <Snippet label="Header" value={`Authorization: Bearer ${agent.token}`} />
            <p className="text-[13px] leading-5 text-muted-foreground">
              Then ask: “Which queue is in trouble, and why?”
            </p>
          </div>
        ) : error ? (
          <p role="alert" className="text-[13px] text-status-danger">
            {error.message}
          </p>
        ) : (
          <p
            className="flex items-center gap-2 text-[13px] text-muted-foreground"
            aria-live="polite"
          >
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
            Creating a token…
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Snippet({ label, value }: { label: string; value: string }) {
  return (
    // Holds the token, which has no place in a recording of the page.
    <div className="ph-no-capture space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="eyebrow">{label}</span>
        <CopyButton value={value} label={label} />
      </div>
      <code className="block break-all rounded-md border bg-muted/40 px-2.5 py-2 font-mono text-xs leading-5">
        {value}
      </code>
    </div>
  )
}
