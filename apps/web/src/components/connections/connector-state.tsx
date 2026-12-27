import { Loader2 } from 'lucide-react'
import { formatRelativeAlertTime } from '@/components/alerts/alert-primitives'
import type { ConnectorStatus } from '@/hooks/use-connector'
import { cn } from '@/lib/utils'

const STATE: Record<ConnectorStatus['state'], { label: string; dot: string }> = {
  waiting: { label: 'Waiting for the connector', dot: 'bg-status-neutral' },
  online: { label: 'Connector online', dot: 'bg-status-success' },
  reconnecting: { label: 'Connector is reconnecting', dot: 'bg-status-warning' },
  offline: { label: 'Connector offline', dot: 'bg-status-danger' },
  revoked: { label: 'No valid token', dot: 'bg-status-danger' },
}

export function ConnectorState({
  status,
}: {
  status: Pick<ConnectorStatus, 'state' | 'lastSeenAt' | 'version'>
}) {
  const { label, dot } = STATE[status.state]
  const details = [
    status.state !== 'online' && status.lastSeenAt
      ? `last seen ${formatRelativeAlertTime(status.lastSeenAt)}`
      : null,
    status.version ? `version ${status.version}` : null,
  ].filter(Boolean)
  return (
    <div className="flex items-center gap-2.5 text-[13px]" aria-live="polite">
      {status.state === 'waiting' ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden />
      ) : (
        <span className={cn('h-2 w-2 shrink-0 rounded-full', dot)} aria-hidden />
      )}
      <span className="font-medium">{label}</span>
      {details.length > 0 ? (
        <span className="text-xs text-muted-foreground">{details.join(' · ')}</span>
      ) : null}
    </div>
  )
}
