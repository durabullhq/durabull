import { createFileRoute, Outlet, useLocation } from '@tanstack/react-router'
import { useConnection } from '@/components/connection-provider'
import { ConnectionUnavailable } from '@/components/connection-unavailable'
import { useAppMode } from '@/hooks/use-app-mode'
import { useConnectorStatus } from '@/hooks/use-connector'
import { isUsableConnection } from '@/lib/connection-usable'

/**
 * Layout route for connection-scoped pages within an organization.
 * All routes under /$orgSlug/c/:connectionId use this layout.
 */
export const Route = createFileRoute('/$orgSlug/c/$connectionId')({
  component: ConnectionLayout,
})

/** The one page a paused or disabled connection still serves: its alert rules. */
function isAlertRulesPath(pathname: string): boolean {
  return /\/alerts\/rules\/?$/.test(pathname)
}

/** Not a queue that is called "alerts". */
function isAlertsPath(pathname: string): boolean {
  return /^\/[^/]+\/c\/[^/]+\/alerts(\/|$)/.test(pathname)
}

function ConnectionLayout() {
  const { orgSlug, connectionId } = Route.useParams()
  const { connections, canManage } = useConnection()
  const pathname = useLocation({ select: (location) => location.pathname })
  const connection = connections.find((candidate) => candidate.id === connectionId)

  const { connectors } = useAppMode()
  const usable = connection !== undefined && isUsableConnection(connection)
  const isPrivate = connectors && usable && connection.kind === 'connector'
  const { data: connector } = useConnectorStatus(isPrivate ? connectionId : null, { watch: true })
  const isAway =
    isPrivate && connector !== undefined && !['online', 'reconnecting'].includes(connector.state)

  // The server refuses every request for a paused or disabled connection.
  // Explain that once here rather than letting each page fail separately.
  if (connection && (!usable || isAway)) {
    // Incidents and rules are stored by Durabull. They stay readable without Redis.
    const onRules = isAway ? isAlertsPath(pathname) : isAlertRulesPath(pathname)
    return (
      <div className="space-y-4">
        <ConnectionUnavailable
          orgSlug={orgSlug}
          connectionId={connectionId}
          connectionName={connection.name}
          reason={isAway ? 'connector' : connection.suspended ? 'paused' : 'disabled'}
          connector={connector}
          showRulesLink={!onRules}
          canManageConnection={canManage === true}
        />
        {onRules ? <Outlet /> : null}
      </div>
    )
  }

  return <Outlet />
}
