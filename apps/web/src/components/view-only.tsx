import { useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { AlertCircle, Eye } from 'lucide-react'
import { connectionsQueryKey, useConnection } from '@/components/connection-provider'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

const EXPLANATION =
  'Your role is Viewer: you can look at everything here but not change it. An owner or admin can change your role.'

/**
 * Tells a viewer once, next to the page title, why this app shows no controls.
 * Nothing for everyone else, and nothing until the role is known.
 */
export function ViewOnlyBadge() {
  if (useConnection().canOperate !== false) return null
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A real button so keyboard focus reveals the explanation. */}
          <button
            type="button"
            className="shrink-0 cursor-default rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            data-testid="view-only-badge"
          >
            <Badge variant="neutral">
              <Eye className="h-3 w-3" aria-hidden />
              View only
            </Badge>
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-64">{EXPLANATION}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/** Replaces a page whose only purpose is to change something, reached by a direct link. */
export function ViewOnlyPage({ title, backTo }: { title: string; backTo: string }) {
  return (
    <EmptyState
      icon={Eye}
      title={title}
      description={EXPLANATION}
      actions={
        <Button asChild variant="outline" size="sm">
          <Link to={backTo}>Go back</Link>
        </Button>
      }
    />
  )
}

/**
 * Replaces an editing page when the role could not be loaded: without it, the
 * page might offer a form whose changes the server refuses.
 */
export function RoleLoadError({ message }: { message: string }) {
  const queryClient = useQueryClient()
  return (
    <EmptyState
      icon={AlertCircle}
      tone="danger"
      title="Your access could not be loaded"
      description={message}
      actions={
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void queryClient.resetQueries({ queryKey: connectionsQueryKey, exact: true })
          }
        >
          Try again
        </Button>
      }
    />
  )
}
