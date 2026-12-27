import { Link } from '@tanstack/react-router'
import { PauseCircle, PowerOff, Unplug } from 'lucide-react'
import { formatRelativeAlertTime } from '@/components/alerts/alert-primitives'
import { Button } from '@/components/ui/button'
import type { ConnectorStatus } from '@/hooks/use-connector'
import { useEntitlement } from '@/hooks/use-entitlement'

/**
 * Why a connection's pages are not available: the plan paused it, it was
 * disabled, or the connector of a private network is not there. Every request for such a connection is refused, so this replaces
 * its pages instead of leaving each one to fail on its own. Alert rules stay
 * reachable, because a connection can only be deleted once its rules are.
 */
export function ConnectionUnavailable({
  orgSlug,
  connectionId,
  connectionName,
  reason,
  connector,
  showRulesLink,
  canManageConnection,
}: {
  orgSlug: string
  connectionId: string
  connectionName: string
  reason: 'paused' | 'disabled' | 'connector'
  /** With reason `connector`: what is known about it. */
  connector?: Pick<ConnectorStatus, 'state' | 'lastSeenAt'>
  /** False when the alert rules are already what is on screen. */
  showRulesLink: boolean
  /** Owners and admins may enable the connection again. */
  canManageConnection: boolean
}) {
  const { canManageBilling } = useEntitlement()
  const paused = reason === 'paused'
  const Icon = paused ? PauseCircle : reason === 'connector' ? Unplug : PowerOff
  const lastSeen = connector?.lastSeenAt
    ? ` It was last seen ${formatRelativeAlertTime(connector.lastSeenAt)}.`
    : ''
  const { title, text } = {
    paused: {
      title: `${connectionName} is paused by your plan`,
      text: 'This organization has more enabled connections than its plan includes, so this one is paused: its queues, workers and alerts are not available. Nothing in your Redis was changed and its settings are kept.',
    },
    disabled: {
      title: `${connectionName} is disabled`,
      text: 'Its queues, workers and alerts are not available while it is disabled. Nothing in your Redis was changed.',
    },
    connector:
      connector?.state === 'waiting'
        ? {
            title: `${connectionName} is waiting for its connector`,
            text: 'This Redis is in a private network. Start the connector there with the token of this connection, and its queues appear here.',
          }
        : connector?.state === 'revoked'
          ? {
              title: `${connectionName} has no connector token`,
              text: 'The token was revoked, so nothing can connect. Create a new one and start the connector with it. Alert rules are not checked until then.',
            }
          : {
              title: `The connector of ${connectionName} is offline`,
              text: `This Redis is in a private network and only reachable through its connector.${lastSeen} Check that it runs and read its log. Your jobs are not affected, but alert rules are not checked until it is back.`,
            },
  }[reason]

  return (
    <div
      className="flex flex-wrap items-start gap-3 rounded-lg border border-status-warning/30 bg-status-warning/10 px-4 py-3 text-[13px] leading-5"
      data-testid="connection-unavailable"
    >
      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-status-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1 basis-64 space-y-1">
        <div className="font-medium">{title}</div>
        <p className="text-muted-foreground">
          {text}{' '}
          {paused && !canManageBilling
            ? 'Ask your organization owner to restore it or upgrade.'
            : null}
          {reason === 'disabled' && !canManageConnection
            ? 'Ask an organization owner or admin to enable it.'
            : null}
          {reason === 'connector' && connector?.state === 'revoked' && !canManageConnection
            ? 'Only an organization owner or admin can create it.'
            : null}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {showRulesLink ? (
          <Button asChild size="xs" variant="outline">
            <Link to="/$orgSlug/c/$connectionId/alerts/rules" params={{ orgSlug, connectionId }}>
              Its alert rules
            </Link>
          </Button>
        ) : null}
        {paused ? (
          canManageBilling ? (
            <Button asChild size="xs">
              <Link to="/$orgSlug/settings/billing" params={{ orgSlug }}>
                Restore or upgrade
              </Link>
            </Button>
          ) : null
        ) : canManageConnection ? (
          <Button asChild size="xs">
            <Link to="/$orgSlug/settings/connections" params={{ orgSlug }}>
              Connection settings
            </Link>
          </Button>
        ) : null}
      </div>
    </div>
  )
}
