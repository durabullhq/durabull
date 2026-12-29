import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents, AnalyticsProperties } from '@durabull/analytics/events'
import { FlaskConical } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useAppMode } from '@/hooks/use-app-mode'
import { demoHref } from '@/lib/demo'

interface DemoLinkProps {
  orgSlug: string
  placement: 'no_connection' | 'onboarding'
}

/**
 * Offers the demo to someone who has not connected Redis yet. Desktop and
 * single-user installs run next to a Redis already, so they get no link.
 */
export function DemoLink({ orgSlug, placement }: DemoLinkProps) {
  const { isAuthless, envConnections } = useAppMode()
  if (isAuthless || envConnections) return null
  return (
    <Button asChild variant="ghost">
      {/* A plain link: the demo is its own page load. */}
      <a
        href={demoHref(orgSlug)}
        onClick={() =>
          trackEvent(AnalyticsEvents.DEMO_OPENED, {
            [AnalyticsProperties.DEMO_KIND]: 'browser',
            [AnalyticsProperties.DEMO_PLACEMENT]: placement,
          })
        }
      >
        <FlaskConical className="h-4 w-4" aria-hidden />
        Look around with demo data
      </a>
    </Button>
  )
}
