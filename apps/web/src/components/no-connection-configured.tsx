import { useQueryClient } from '@tanstack/react-query'
import { Link, Navigate } from '@tanstack/react-router'
import { AlertCircle, Loader2, type LucideIcon } from 'lucide-react'
import { useMemo } from 'react'
import { useAppTopBar } from '@/components/app-top-bar'
import { connectionsQueryKey, useConnection } from '@/components/connection-provider'
import { DemoLink } from '@/components/demo-link'
import { PageTitle } from '@/components/page-title'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { useAppMode } from '@/hooks/use-app-mode'

interface NoConnectionConfiguredProps {
  orgSlug: string
  area: string
  icon: LucideIcon
  description?: string
  /** The same page for one connection, opened instead when the workspace has one after all. */
  connectionPage?: 'workers' | 'analytics' | 'scheduled-jobs' | 'redis-keys'
}

/**
 * Shown in place of a connection-scoped page (queues, workers, analytics…)
 * when the workspace has no Redis connection to read from. The page can be
 * opened directly, so the list may still be loading, have failed, or not be empty.
 */
export function NoConnectionConfigured({
  orgSlug,
  area,
  icon,
  description,
  connectionPage,
}: NoConnectionConfiguredProps) {
  const { envConnections } = useAppMode()
  const { canManage, currentConnection, error } = useConnection()
  const queryClient = useQueryClient()
  const askAdmin = !envConnections && canManage === false

  const topBarConfig = useMemo(() => ({ left: <PageTitle title={area} /> }), [area])

  useAppTopBar(topBarConfig)

  if (canManage === undefined && error) {
    return (
      <EmptyState
        tone="danger"
        icon={AlertCircle}
        title="Connections failed to load"
        description={error.message}
        className="min-h-[min(420px,60vh)]"
        actions={
          <Button
            variant="outline"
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

  if (canManage === undefined) {
    return (
      <div
        className="flex min-h-[min(420px,60vh)] flex-col items-center justify-center gap-3"
        aria-live="polite"
      >
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden />
        <p className="text-[13px] text-muted-foreground">Loading connections…</p>
      </div>
    )
  }

  if (connectionPage && currentConnection) {
    return (
      <Navigate
        to={`/$orgSlug/c/$connectionId/${connectionPage}`}
        params={{ orgSlug, connectionId: currentConnection.id }}
        replace
      />
    )
  }

  const bodyCopy = askAdmin
    ? `${area} needs a Redis connection. Ask an organization owner or admin to connect one.`
    : (description ??
      (envConnections
        ? `${area} needs a Redis connection. This deployment reads connections from DURABULL_REDIS_URL_* environment variables: set them and restart.`
        : `${area} needs a Redis connection. Connect the Redis instance your BullMQ workers use and this page fills in by itself.`))

  return (
    <EmptyState
      icon={icon}
      title="No Redis connection"
      description={bodyCopy}
      className="min-h-[min(420px,60vh)]"
      actions={
        <>
          {askAdmin ? (
            <Button asChild variant="outline">
              <Link to="/$orgSlug/team" params={{ orgSlug }}>
                View team
              </Link>
            </Button>
          ) : (
            <>
              <Button asChild>
                <Link
                  to="/$orgSlug/connections"
                  params={{ orgSlug }}
                  search={envConnections ? undefined : { create: 1 }}
                >
                  {envConnections ? 'View connections' : 'Connect a Redis instance'}
                </Link>
              </Button>
              <Button asChild variant="outline">
                <Link to="/$orgSlug" params={{ orgSlug }} search={{ onboarding: 1 }}>
                  Setup guide
                </Link>
              </Button>
            </>
          )}
          <DemoLink orgSlug={orgSlug} placement="no_connection" />
        </>
      }
    />
  )
}
