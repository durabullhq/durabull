import { Link } from '@tanstack/react-router'
import { PauseCircle, PowerOff, Unplug, WifiOff } from 'lucide-react'
import { formatRelativeAlertTime } from '@/components/alerts/alert-primitives'
import { ReconnectButton } from '@/components/connections/reconnect-button'
import { Button } from '@/components/ui/button'
import type { ConnectorStatus } from '@/hooks/use-connector'
import { useEntitlement } from '@/hooks/use-entitlement'
import { type ConnectionOutage, formatOutageDay } from '@/lib/connection-usable'
import { cn } from '@/lib/utils'

/**
 * Why a connection's pages are not available: the plan paused it, it was
 * disabled, its Redis was gone for too long, or the connector of a private
 * network is not there. Every request for such a connection is refused, so this
 * replaces its pages instead of leaving each one to fail on its own. Alert rules
 * stay reachable, because a connection can only be deleted once its rules are.
 *
 * With reason `unreachable` it also warns above the pages before the suspension.
 */
export function ConnectionUnavailable({
  orgSlug,
  connectionId,
  connectionName,
  reason,
  connector,
  outage,
  showRulesLink,
  canManageConnection,
}: {
  orgSlug: string
  connectionId: string
  connectionName: string
  reason: 'paused' | 'disabled' | 'connector' | 'unreachable'
  /** With reason `connector`: what is known about it. */
  connector?: Pick<ConnectorStatus, 'state' | 'lastSeenAt'>
  /** What is known about its unreachable Redis. */
  outage?: ConnectionOutage | null
  /** False when the alert rules are already what is on screen. */
  showRulesLink: boolean
  /** Owners and admins may enable the connection again. */
  canManageConnection: boolean
}) {
  const { canManageBilling } = useEntitlement()
  const paused = reason === 'paused'
  const Icon = { paused: PauseCircle, disabled: PowerOff, connector: Unplug, unreachable: WifiOff }[
    reason
  ]
  const isSuspended = reason === 'unreachable' && Boolean(outage?.suspendedAt)
  const suspension = outage?.suspendsAt
    ? ` Durabull suspends this connection on ${formatOutageDay(outage.suspendsAt)} unless it is back by then.`
    : ''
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
    unreachable: isSuspended
      ? {
          title: `${connectionName} is suspended`,
          text: `Its Redis could not be reached${outage ? ` since ${formatOutageDay(outage.since)}` : ''}, so Durabull stopped trying. Polling, analytics and alerts are off until it is reconnected. Its settings, alert rules and history are kept.`,
        }
      : {
          title: `${connectionName} cannot be reached`,
          text: `Its Redis has not answered${outage ? ` since ${formatOutageDay(outage.since)}` : ''}, so alert rules are not checked and data may be out of date.${suspension}`,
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
              text: `This Redis is in a private network and only reachable through its connector.${lastSeen} Check that it runs and read its log. Your jobs are not affected, but alert rules are not checked until it is back.${suspension}`,
            },
  }[reason]

  return (
    <div
      className={cn(
        'flex flex-wrap items-start gap-3 rounded-lg border px-4 py-3 text-[13px] leading-5',
        isSuspended
          ? 'border-status-danger/30 bg-status-danger/10'
          : 'border-status-warning/30 bg-status-warning/10'
      )}
      data-testid="connection-unavailable"
    >
      <Icon
        className={cn(
          'mt-0.5 h-4 w-4 shrink-0',
          isSuspended ? 'text-status-danger' : 'text-status-warning'
        )}
        aria-hidden="true"
      />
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
          {reason === 'unreachable' && !canManageConnection
            ? 'Ask an organization owner or admin to reconnect it.'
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
          <>
            <Button asChild size="xs" variant={reason === 'unreachable' ? 'outline' : 'default'}>
              <Link to="/$orgSlug/settings/connections" params={{ orgSlug }}>
                Connection settings
              </Link>
            </Button>
            {reason === 'unreachable' ? (
              <ReconnectButton connectionId={connectionId} connectionName={connectionName} />
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  )
}
