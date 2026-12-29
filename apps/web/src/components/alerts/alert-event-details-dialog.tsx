import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Loader2, RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import { toast } from 'sonner'
import { formatActorSuffix, getSuppressedCount } from '@/components/alerts/alert-event-helpers'
import {
  AlertStatusBadge,
  AlertTypeBadge,
  formatAlertDate,
  getAlertEventDisplayStatus,
} from '@/components/alerts/alert-primitives'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  type AlertDeliveryRecord,
  type AlertEventRecord,
  useRetryAlertDelivery,
} from '@/hooks/use-alerts'
import { cn } from '@/lib/utils'

const CHANNEL_LABELS: Record<AlertDeliveryRecord['channelType'], string> = {
  email: 'Email',
  linear: 'Linear',
  webhook: 'Webhook',
  slack: 'Slack',
  pagerduty: 'PagerDuty',
  destination: 'Destination',
}

function externalLinkLabel(delivery: AlertDeliveryRecord): string {
  if (delivery.channelType === 'slack') {
    return delivery.externalIdentifier
      ? `View in Slack (${delivery.externalIdentifier})`
      : 'View in Slack'
  }
  return delivery.externalIdentifier ?? 'Open Linear issue'
}

const DELIVERY_STATUS_VARIANT: Record<
  AlertDeliveryRecord['status'],
  'success' | 'destructive' | 'warning' | 'outline'
> = {
  delivered: 'success',
  failed: 'destructive',
  claimed: 'warning',
  pending: 'outline',
}

function isRetryable(status: AlertDeliveryRecord['status']): boolean {
  return status === 'failed' || status === 'claimed'
}

interface AlertEventDetailsDialogProps {
  orgSlug: string
  event: AlertEventRecord | null
  open: boolean
  onOpenChange: (open: boolean) => void
  canRetryDelivery?: boolean
}

export function AlertEventDetailsDialog({
  orgSlug,
  event,
  open,
  onOpenChange,
  canRetryDelivery = false,
}: AlertEventDetailsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        {event ? (
          <AlertEventDetails
            orgSlug={orgSlug}
            event={event}
            canRetryDelivery={canRetryDelivery}
            onLeave={() => onOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function AlertEventDetails({
  orgSlug,
  event,
  canRetryDelivery,
  onLeave,
}: {
  orgSlug: string
  event: AlertEventRecord
  canRetryDelivery: boolean
  onLeave: () => void
}) {
  const retryMutation = useRetryAlertDelivery()
  const contextEntries = formatContextEntries(event)
  const displayStatus = getAlertEventDisplayStatus(event)
  const suppressedCount = getSuppressedCount(event)

  async function handleRetry(delivery: AlertDeliveryRecord) {
    try {
      await retryMutation.mutateAsync({
        connectionId: event.connectionId,
        eventId: event.id,
        deliveryId: delivery.id,
      })
      toast.success('Delivery retried', {
        description: `Re-attempted ${CHANNEL_LABELS[delivery.channelType]} delivery.`,
      })
    } catch (error) {
      toast.error('Retry failed', {
        description: error instanceof Error ? error.message : 'An unexpected error occurred.',
      })
    }
  }

  return (
    <>
      <DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <AlertStatusBadge
            status={event.status}
            acknowledged={displayStatus === 'acknowledged'}
            emphasize={displayStatus === 'firing'}
          />
          <AlertTypeBadge type={event.type} compact />
          <Badge variant="outline" className="bg-card">
            {event.queueName}
          </Badge>
          {event.status === 'suppressed' && suppressedCount > 1 ? (
            <Badge variant="secondary">×{suppressedCount} suppressed</Badge>
          ) : null}
        </div>
        <DialogTitle className="pt-2 text-base leading-6">{event.summary}</DialogTitle>
        <DialogDescription>
          Fired {formatAlertDate(event.firedAt)}
          {event.status === 'resolved' && event.resolvedAt
            ? ` · Resolved ${formatAlertDate(event.resolvedAt)}`
            : ''}
        </DialogDescription>
        {event.acknowledgedAt ? (
          <DialogDescription>
            Acknowledged{formatActorSuffix(event.acknowledgedByName)} ·{' '}
            {formatAlertDate(event.acknowledgedAt)}
          </DialogDescription>
        ) : null}
      </DialogHeader>

      {contextEntries.length > 0 || event.context?.announcedWith ? (
        <section className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Event context
          </h4>
          <dl className="grid gap-x-4 gap-y-2 rounded-lg border bg-muted/40 p-3 text-sm sm:grid-cols-[160px_1fr]">
            {contextEntries.map(({ label, value }) => (
              <div key={label} className="contents">
                <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
                <dd
                  className={cn(
                    'min-w-0 break-words text-xs',
                    typeof value === 'string' && 'font-mono'
                  )}
                >
                  {value}
                </dd>
              </div>
            ))}
            {event.context?.announcedWith ? (
              <div className="contents">
                <dt className="text-xs font-medium text-muted-foreground">Announced With</dt>
                <dd className="break-words text-xs">
                  {event.announcedWith ? (
                    <Link
                      to="/$orgSlug/c/$connectionId/alerts"
                      params={{ orgSlug, connectionId: event.announcedWith.connectionId }}
                      search={{ status: 'all', queue: event.announcedWith.queueName }}
                      onClick={onLeave}
                      className="font-medium underline underline-offset-2 hover:no-underline"
                    >
                      {event.announcedWith.ruleName} · {event.announcedWith.queueName}
                    </Link>
                  ) : event.announcedWith === null ? (
                    'An incident that no longer exists'
                  ) : (
                    'Another incident of the same rule'
                  )}
                </dd>
              </div>
            ) : null}
          </dl>
        </section>
      ) : null}

      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Delivery attempts
        </h4>
        {event.deliveries.length === 0 ? (
          <p className="rounded-lg border border-dashed bg-muted/40 p-3 text-sm text-muted-foreground">
            {event.context?.announcedWith
              ? event.announcedWith === null
                ? 'This incident was announced in the message of another incident, which no longer exists.'
                : 'This incident was announced in the message of another incident of the same rule. The delivery attempts are listed there.'
              : 'No notification channels were configured when this alert fired, so nothing was delivered.'}
          </p>
        ) : (
          <ul className="space-y-2">
            {event.deliveries.map((delivery) => (
              <DeliveryRow
                key={delivery.id}
                delivery={delivery}
                onRetry={canRetryDelivery ? () => handleRetry(delivery) : undefined}
                isRetrying={
                  retryMutation.isPending && retryMutation.variables?.deliveryId === delivery.id
                }
              />
            ))}
          </ul>
        )}
      </section>
    </>
  )
}

function DeliveryRow({
  delivery,
  onRetry,
  isRetrying,
}: {
  delivery: AlertDeliveryRecord
  onRetry?: () => void
  isRetrying: boolean
}) {
  const httpStatus = delivery.providerMetadata?.httpStatus
  const responseSnippet = delivery.providerMetadata?.responseBodySnippet
  const deliveryTarget =
    typeof delivery.providerMetadata?.destinationName === 'string'
      ? delivery.providerMetadata.destinationName
      : typeof delivery.providerMetadata?.url === 'string'
        ? delivery.providerMetadata.url
        : delivery.target
  // Left out on purpose, which is not an error.
  const isLeftOut = delivery.providerMetadata?.pagerDutyState === 'left_out'
  const isSimulated = delivery.providerMetadata?.simulated === true

  return (
    <li className="rounded-lg border bg-card p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">{CHANNEL_LABELS[delivery.channelType]}</span>
            <Badge
              variant={
                isLeftOut || isSimulated ? 'outline' : DELIVERY_STATUS_VARIANT[delivery.status]
              }
              className="capitalize"
            >
              {isSimulated ? 'simulated' : isLeftOut ? 'not paged' : delivery.status}
            </Badge>
            {typeof delivery.attemptCount === 'number' && delivery.attemptCount > 0 ? (
              <span className="text-xs text-muted-foreground">
                {delivery.attemptCount} attempt{delivery.attemptCount === 1 ? '' : 's'}
              </span>
            ) : null}
          </div>
          {deliveryTarget ? (
            <p className="truncate font-mono text-xs text-muted-foreground">{deliveryTarget}</p>
          ) : null}
          {isSimulated ? (
            <p className="text-xs text-muted-foreground">Not sent, because this is a demo.</p>
          ) : null}
        </div>
        {onRetry && isRetryable(delivery.status) ? (
          <Button type="button" size="xs" variant="outline" onClick={onRetry} disabled={isRetrying}>
            {isRetrying ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                Retrying
              </>
            ) : (
              <>
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                {isLeftOut ? 'Page now' : 'Retry'}
              </>
            )}
          </Button>
        ) : null}
      </div>

      {delivery.externalUrl ? (
        <a
          href={delivery.externalUrl}
          target="_blank"
          rel="noreferrer"
          className="mt-2 inline-flex items-center gap-1 text-xs font-medium text-foreground hover:underline"
        >
          {externalLinkLabel(delivery)}
          <ArrowUpRight className="h-3 w-3" />
        </a>
      ) : null}

      <PagerDutyResolution metadata={delivery.providerMetadata} />

      {typeof httpStatus === 'number' ? (
        <p className="mt-2 text-xs text-muted-foreground">HTTP {httpStatus}</p>
      ) : null}

      {isLeftOut && delivery.lastError ? (
        <p className="mt-2 break-words text-xs text-muted-foreground">{delivery.lastError}</p>
      ) : delivery.lastError ? (
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-status-danger/30 bg-status-danger/10 p-2 text-xs text-status-danger">
          {delivery.lastError}
        </pre>
      ) : null}

      {typeof responseSnippet === 'string' && responseSnippet.length > 0 ? (
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-2 text-xs text-muted-foreground">
          {responseSnippet}
        </pre>
      ) : null}
    </li>
  )
}

/** Whether the PagerDuty incident of a resolved alert was closed too. */
function PagerDutyResolution({ metadata }: { metadata?: Record<string, unknown> }) {
  if (metadata?.pagerDutyState === 'resolved') {
    return <p className="mt-2 text-xs text-muted-foreground">Incident resolved in PagerDuty</p>
  }
  if (metadata?.pagerDutyState !== 'resolve_failed') return null
  return (
    <p className="mt-2 break-words text-xs text-status-danger">
      An incident may still be open in PagerDuty: closing it failed. Check there and resolve it.
      {typeof metadata.pagerDutyResolveError === 'string'
        ? ` ${metadata.pagerDutyResolveError}`
        : ''}
    </p>
  )
}

type ContextFormat = { label: string; format?: (value: unknown) => string }

const duration: ContextFormat = { label: 'Duration', format: (value) => `${value} min` }

/** Null for what only repeats the rule or the list of schedules. */
const CONTEXT_FORMATS: Partial<
  Record<AlertEventRecord['type'], Record<string, ContextFormat | null>>
> = {
  workers_missing: {
    workers: { label: 'Connected workers' },
    waiting: { label: 'Waiting jobs' },
    minutes: duration,
    minWorkers: null,
    missingMinutes: null,
    onlyWhenWaiting: null,
  },
  backlog: {
    waiting: { label: 'Waiting jobs' },
    minutes: duration,
    minWaiting: null,
    backlogMinutes: null,
  },
  schedule_missed: {
    graceMinutes: null,
    paused: null,
    missedSchedules: null,
    schedulerId: null,
    dueAt: null,
  },
}

const MAX_LISTED_SCHEDULES = 5
const SCHEDULE_STATES: Record<string, string> = {
  waiting: 'not started',
  stopped: 'no next run planned',
}

/** Incidents name only the newest schedules, and count all of them. */
function MissedSchedules({ schedules, total }: { schedules: unknown[]; total: unknown }) {
  const listed = schedules
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .slice(0, MAX_LISTED_SCHEDULES)
  const others = Math.max(schedules.length, Number(total) || 0) - listed.length
  return (
    <ul className="space-y-1.5">
      {listed.map(({ id, dueAt, state }) => (
        <li key={String(id)}>
          <span className="font-mono">{String(id)}</span>
          <span className="block text-muted-foreground">
            Due {formatAlertDate(typeof dueAt === 'string' ? dueAt : null)}
            {SCHEDULE_STATES[String(state)] ? ` · ${SCHEDULE_STATES[String(state)]}` : ''}
          </span>
        </li>
      ))}
      {others > 0 ? <li className="text-muted-foreground">and {others} more</li> : null}
    </ul>
  )
}

function formatContextEntries({
  type,
  context,
}: AlertEventRecord): Array<{ label: string; value: ReactNode }> {
  const entries: Array<{ label: string; value: ReactNode }> = []
  for (const [key, raw] of Object.entries(context ?? {})) {
    if (raw === null || raw === undefined || raw === '') continue
    const known = CONTEXT_FORMATS[type]?.[key]
    if (known === null) continue
    if (known) {
      entries.push({ label: known.label, value: known.format?.(raw) ?? String(raw) })
      continue
    }
    if (type === 'schedule_missed' && key === 'schedules' && Array.isArray(raw)) {
      entries.push({
        label: 'Missed schedules',
        value: <MissedSchedules schedules={raw} total={context.missedSchedules} />,
      })
      continue
    }
    // What the monitor remembers about the message; the summary says the same.
    if (key === 'announcement') continue
    // An ID says nothing to people. It is shown as a link instead.
    if (key === 'announcedWith') continue
    const value =
      typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean'
        ? String(raw)
        : Array.isArray(raw) && raw.every((item) => typeof item === 'string')
          ? raw.join(', ')
          : JSON.stringify(raw)
    entries.push({ label: humanizeKey(key), value })
  }
  return entries
}

function humanizeKey(key: string): string {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ')
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}
