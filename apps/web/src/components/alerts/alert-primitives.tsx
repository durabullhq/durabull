import {
  BellRing,
  CalendarX2,
  CircleHelp,
  GaugeCircle,
  Layers,
  Moon,
  ServerCog,
  Siren,
  TriangleAlert,
  Unplug,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import type {
  AlertEventRecord,
  AlertEventStatus,
  AlertRuleRecord,
  AlertRuleState,
  EditableAlertRule,
  StoredAlertRuleType,
} from '@/hooks/use-alerts'
import { cn, formatDateWithTimezone } from '@/lib/utils'

const ALERT_TYPE_META: Record<
  StoredAlertRuleType,
  {
    label: string
    shortLabel: string
    icon: React.ComponentType<{ className?: string }>
    description: string
  }
> = {
  failure_threshold: {
    label: 'Failure Threshold',
    shortLabel: 'Threshold',
    icon: TriangleAlert,
    description: 'Fires when new failures cross a configured count inside a time window.',
  },
  failure_rate: {
    label: 'Failure Rate',
    shortLabel: 'Rate',
    icon: GaugeCircle,
    description: 'Fires when the queue failure percentage rises above an acceptable limit.',
  },
  queue_stalled: {
    label: 'Queue Stalled',
    shortLabel: 'Stalled',
    icon: Siren,
    description: 'Fires when work is backing up and the queue stops completing jobs.',
  },
  job_failed: {
    label: 'Job Failed',
    shortLabel: 'Job',
    icon: BellRing,
    description: 'Creates a deduplicated incident for each failed job id.',
  },
  workers_missing: {
    label: 'Workers Missing',
    shortLabel: 'Workers',
    icon: Unplug,
    description: 'Fires when a queue has no connected workers, or too few, for a while.',
  },
  backlog: {
    label: 'Backlog',
    shortLabel: 'Backlog',
    icon: Layers,
    description: 'Fires when too many jobs have been waiting for a while.',
  },
  schedule_missed: {
    label: 'Schedule Missed',
    shortLabel: 'Schedule',
    icon: CalendarX2,
    description: 'Fires when a scheduled job does not start within a grace period.',
  },
  redis_health: {
    label: 'Redis Health',
    shortLabel: 'Redis',
    icon: ServerCog,
    description: 'Fires when Redis memory, CPU, client, or resource pressure crosses a limit.',
  },
  unknown: {
    label: 'Unknown Type',
    shortLabel: 'Unknown',
    icon: CircleHelp,
    description: 'This version of Durabull does not know this type of rule and does not check it.',
  },
}

export function isEditableRule(rule: AlertRuleRecord): rule is EditableAlertRule {
  return rule.type !== 'unknown'
}

export function UnknownRuleTypeNotice() {
  return (
    <div className="rounded-lg border border-border/70 bg-background px-6 py-8">
      <h2 className="text-xl font-semibold">This rule cannot be edited here</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        It was created by a newer version of Durabull. This version does not know its type and does
        not check it. You can still mute or delete it in the list of rules.
      </p>
    </div>
  )
}

export function getAlertTypeMeta(type: StoredAlertRuleType) {
  return ALERT_TYPE_META[type]
}

export function AlertTypeBadge({
  type,
  compact = false,
}: {
  type: StoredAlertRuleType
  compact?: boolean
}) {
  const meta = getAlertTypeMeta(type)
  const Icon = meta.icon

  return (
    <Badge variant="neutral" className="gap-1">
      <Icon className="h-3 w-3" />
      {compact ? meta.shortLabel : meta.label}
    </Badge>
  )
}

export type AlertEventDisplayStatus = 'firing' | 'acknowledged' | 'resolved' | 'suppressed'

/** Acknowledged is derived, not a stored status: a firing event with ack provenance. */
export function getAlertEventDisplayStatus(
  event: Pick<AlertEventRecord, 'status' | 'acknowledgedAt'>
): AlertEventDisplayStatus {
  if (event.status === 'firing' && event.acknowledgedAt) return 'acknowledged'
  return event.status
}

export function AlertStatusBadge({
  status,
  acknowledged = false,
  emphasize = false,
}: {
  status: AlertEventStatus
  acknowledged?: boolean
  emphasize?: boolean
}) {
  const isAcknowledged = status === 'firing' && acknowledged
  const variant = isAcknowledged
    ? 'warning'
    : status === 'firing'
      ? 'destructive'
      : status === 'resolved'
        ? 'success'
        : 'outline'

  return (
    <Badge
      variant={variant}
      className={cn('capitalize', status === 'suppressed' && 'text-muted-foreground')}
    >
      {status === 'firing' && !isAcknowledged ? (
        <span className="relative flex h-1.5 w-1.5">
          {emphasize ? (
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-status-danger opacity-70" />
          ) : null}
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-status-danger" />
        </span>
      ) : null}
      {isAcknowledged ? 'Acknowledged' : status}
    </Badge>
  )
}

export function RuleStateBadge({
  state,
  mutedUntil,
}: {
  state: AlertRuleState
  mutedUntil?: Date | string | null
}) {
  if (state === 'snoozed') {
    const remaining = formatAlertTimeRemaining(mutedUntil)

    return (
      <Badge variant="warning" className="gap-1" data-testid="rule-state-badge">
        <Moon className="h-3 w-3" />
        Snoozed{remaining ? ` · ${remaining} left` : ''}
      </Badge>
    )
  }

  if (state === 'disabled') {
    return (
      <Badge variant="neutral" data-testid="rule-state-badge">
        Muted
      </Badge>
    )
  }

  return (
    <Badge variant="success" data-testid="rule-state-badge">
      Enabled
    </Badge>
  )
}

export function formatAlertDate(value: Date | string | number | null | undefined) {
  const timestamp = toTimestamp(value)
  if (!timestamp) return '—'
  return formatDateWithTimezone(timestamp)
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

function formatCompactDuration(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(1, Math.round(ms / MINUTE_MS))}m`
  if (ms < DAY_MS) return `${Math.round(ms / HOUR_MS)}h`
  return `${Math.round(ms / DAY_MS)}d`
}

/** Compact "5m ago" style relative timestamp for table rows. */
export function formatRelativeAlertTime(value: Date | string | number | null | undefined): string {
  const timestamp = toTimestamp(value)
  if (!timestamp) return '—'
  const elapsed = Date.now() - timestamp
  if (elapsed < MINUTE_MS) return 'just now'
  return `${formatCompactDuration(elapsed)} ago`
}

/** Compact "3h" style duration until a future timestamp, or null when passed/absent. */
export function formatAlertTimeRemaining(
  value: Date | string | number | null | undefined
): string | null {
  const timestamp = toTimestamp(value)
  if (!timestamp) return null
  const remaining = timestamp - Date.now()
  if (remaining <= 0) return null
  return formatCompactDuration(remaining)
}

function toTimestamp(value: Date | string | number | null | undefined): number | undefined {
  if (!value) return undefined
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}
