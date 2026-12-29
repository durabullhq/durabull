import { ArrowRight, FlaskConical } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { demoExits } from '@/lib/demo'

/**
 * Stays above every page of the demo. Its links load a new page on purpose:
 * that is what ends the demo and everything held in memory for it.
 */
export function DemoBanner() {
  const { signedIn, connect, leave } = demoExits()
  return (
    <section
      aria-label="Demo"
      data-testid="demo-banner"
      className="flex shrink-0 items-center gap-3 border-b border-status-warning/40 bg-status-warning/10 px-4 py-1.5 text-[13px] text-foreground md:px-5"
    >
      <p className="flex min-w-0 flex-1 items-center gap-2">
        <FlaskConical className="h-4 w-4 shrink-0 text-status-warning" aria-hidden />
        <span className="shrink-0 font-semibold">Demo data</span>
        <span className="hidden min-w-0 truncate text-muted-foreground sm:inline">
          A made-up company. Nothing here is real, and reloading resets your changes.
        </span>
      </p>
      <Button asChild variant="ghost" size="xs">
        <a href={leave}>{signedIn ? 'Exit demo' : 'Sign in'}</a>
      </Button>
      <Button asChild size="xs">
        <a href={connect}>
          {signedIn ? 'Connect your Redis' : 'Sign up'}
          <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </a>
      </Button>
    </section>
  )
}

/** Shown instead of the settings, which would ask for real secrets. */
export function DemoSettingsNotice() {
  const { signedIn, connect } = demoExits()
  return (
    <EmptyState
      icon={FlaskConical}
      title="Settings are not part of the demo"
      description="Connections, alert destinations and integrations belong to a real workspace. The demo needs no Redis URL and no other secret."
      className="min-h-[min(420px,60vh)]"
      actions={
        <Button asChild>
          <a href={connect}>{signedIn ? 'Connect your Redis' : 'Sign up'}</a>
        </Button>
      }
    />
  )
}
