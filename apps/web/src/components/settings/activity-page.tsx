import { isOwnerOrAdminRole } from '@durabull/utils/roles'
import { AlertTriangle, Download, History, RefreshCw, ShieldCheck } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { toast } from 'sonner'
import { FeatureUpgradeNote } from '@/components/billing/plan-access'
import { SettingsPage } from '@/components/settings/settings-layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Panel } from '@/components/ui/section'
import { Select } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  type ActivityEntry,
  type ActivityFilters,
  NO_ACTIVITY_FILTERS,
  useActivity,
  useExportActivity,
} from '@/hooks/use-activity'
import { useAuth } from '@/hooks/use-auth'
import { useEntitlement } from '@/hooks/use-entitlement'
import { useOrganizationMembers } from '@/hooks/use-organization'
import { isPlanDenial } from '@/lib/api'

const CATEGORIES = [
  ['queue', 'Queues'],
  ['job', 'Jobs'],
  ['scheduler', 'Schedulers'],
  ['connection', 'Connections and Redis keys'],
  ['alert', 'Alerts'],
  ['team', 'Team and organization'],
  ['service_account', 'Service accounts'],
  ['integration', 'Integrations'],
  ['billing', 'Billing'],
] as const

const SOURCES = [
  ['app', 'App'],
  ['mcp', 'MCP client of a person'],
  ['service_account', 'Service account'],
  ['slack', 'Slack'],
  ['system', 'Durabull itself'],
] as const

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
const TYPING_PAUSE_MS = 300

export function ActivityPage() {
  const { user } = useAuth()
  const members = useOrganizationMembers()
  const role = members.data?.find((member) => member.userId === user?.id)?.role
  const entitlement = useEntitlement()
  const isAdmin = isOwnerOrAdminRole(role)

  // The server decides; this only avoids asking for what it would refuse.
  if (!isAdmin) {
    if (members.isLoading)
      return (
        <ActivityShell>
          <LoadingRows />
        </ActivityShell>
      )
    return (
      <ActivityShell>
        <EmptyState
          icon={ShieldCheck}
          title="Only owners and admins can see activity"
          description="Ask one of them if you need to know who changed something."
        />
      </ActivityShell>
    )
  }
  if (entitlement.isLoading)
    return (
      <ActivityShell>
        <LoadingRows />
      </ActivityShell>
    )
  if (!entitlement.can('activity.audit_log')) {
    return (
      <ActivityShell>
        <FeatureUpgradeNote feature="activity.audit_log" />
        <p className="px-1 text-xs text-muted-foreground">
          Durabull already records activity for this organization and keeps it for 90 days. It shows
          here as soon as the plan includes it.
        </p>
      </ActivityShell>
    )
  }
  return <ActivityLog />
}

function ActivityShell({
  actions,
  children,
}: {
  actions?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <SettingsPage
      wide
      title="Activity"
      description="Who changed what in this organization, and when. Times are in your time zone."
      actions={actions}
      data-testid="activity"
    >
      {children}
    </SettingsPage>
  )
}

function ActivityLog() {
  const [draft, setDraft] = useState(NO_ACTIVITY_FILTERS)
  const [filters, setFilters] = useState(NO_ACTIVITY_FILTERS)
  useEffect(() => {
    const timer = window.setTimeout(() => setFilters(draft), TYPING_PAUSE_MS)
    return () => window.clearTimeout(timer)
  }, [draft])

  const activity = useActivity(filters, true)
  const exportActivity = useExportActivity()
  const pages = activity.data?.pages ?? []
  const entries = pages.flatMap((page) => page.entries)
  const info = pages[0]
  const isFiltered = Object.values(filters).some((value) => value.trim() !== '')
  const clear = () => {
    setDraft(NO_ACTIVITY_FILTERS)
    setFilters(NO_ACTIVITY_FILTERS)
  }

  return (
    <ActivityShell
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={activity.isFetching}
            onClick={() => void activity.refetch()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            Refresh
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={exportActivity.isPending || entries.length === 0}
            title={
              info
                ? `The entries that match the filters, at most the newest ${info.maxExportEntries.toLocaleString()}`
                : undefined
            }
            onClick={() =>
              exportActivity.mutate(filters, {
                onError: (error) => {
                  // The upgrade prompt already explains a plan denial.
                  if (isPlanDenial(error)) return
                  toast.error('Could not export the activity', {
                    description: error instanceof Error ? error.message : undefined,
                  })
                },
              })
            }
          >
            <Download className="h-3.5 w-3.5" aria-hidden />
            {exportActivity.isPending ? 'Exporting…' : 'Export CSV'}
          </Button>
        </>
      }
    >
      <Panel>
        <Filters
          value={draft}
          onChange={(change) => setDraft((current) => ({ ...current, ...change }))}
          onClear={isFiltered ? clear : undefined}
        />
        {activity.isLoading ? (
          <LoadingRows bare />
        ) : activity.isError && entries.length === 0 ? (
          <EmptyState
            size="inline"
            tone="danger"
            icon={AlertTriangle}
            title="Activity could not be loaded"
            description={activity.error instanceof Error ? activity.error.message : undefined}
            actions={
              <Button variant="outline" size="xs" onClick={() => void activity.refetch()}>
                Try again
              </Button>
            }
          />
        ) : entries.length === 0 ? (
          <EmptyState
            size="inline"
            icon={History}
            title={isFiltered ? 'Nothing matches these filters' : 'Nothing recorded yet'}
            description={
              isFiltered
                ? 'Try another name, action or period.'
                : 'Changes appear here from now on: purged queues, removed jobs, edited connections, new members and more.'
            }
            actions={
              isFiltered ? (
                <Button variant="outline" size="xs" onClick={clear}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <EntriesTable entries={entries} />
        )}
        {activity.hasNextPage ? (
          <div className="flex items-center justify-center gap-3 border-t px-4 py-2.5">
            {activity.isFetchNextPageError ? (
              <p role="alert" className="text-xs text-status-danger">
                Older entries could not be loaded.
              </p>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={activity.isFetchingNextPage}
              onClick={() => void activity.fetchNextPage()}
            >
              {activity.isFetchingNextPage ? 'Loading…' : 'Show older'}
            </Button>
          </div>
        ) : null}
      </Panel>
      <output className="sr-only">
        {activity.isLoading ? 'Loading activity' : `${entries.length} entries shown`}
      </output>
      {info ? (
        <p className="max-w-3xl px-1 text-xs leading-5 text-muted-foreground">
          Entries are kept for {info.retentionDays} days. Reading data is not listed, except opening
          a connection with its Redis URL. When one person repeats the same action more than{' '}
          {info.routineEntriesPerHour} times within an hour, such as retrying jobs, further ones are
          counted in a single entry. For pauses, schedulers and alert rules that starts at{' '}
          {info.frequentEntriesPerHour.toLocaleString()}. Deletions, purges, team changes, secrets
          and billing are always listed one by one. Changes made while an older version of Durabull
          was running, for example during an update, are missing.
        </p>
      ) : null}
    </ActivityShell>
  )
}

function Filters({
  value,
  onChange,
  onClear,
}: {
  value: ActivityFilters
  onChange: (change: Partial<ActivityFilters>) => void
  onClear?: () => void
}) {
  const id = useId()
  return (
    <search
      aria-label="Filter activity"
      className="grid grid-cols-2 items-end gap-x-3 gap-y-2.5 border-b px-4 py-3 md:grid-cols-3"
    >
      <Field id={`${id}-person`} label="Person or AI client">
        <Input
          id={`${id}-person`}
          value={value.person}
          maxLength={100}
          placeholder="Any"
          onChange={(event) => onChange({ person: event.target.value })}
        />
      </Field>
      <Field id={`${id}-target`} label="Connection, queue or item">
        <Input
          id={`${id}-target`}
          value={value.target}
          maxLength={200}
          placeholder="Any"
          onChange={(event) => onChange({ target: event.target.value })}
        />
      </Field>
      <Field id={`${id}-category`} label="Action">
        <Select
          id={`${id}-category`}
          value={value.category}
          onChange={(event) => onChange({ category: event.target.value })}
        >
          <option value="">All actions</option>
          {CATEGORIES.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
      <Field id={`${id}-source`} label="Through">
        <Select
          id={`${id}-source`}
          value={value.source}
          onChange={(event) => onChange({ source: event.target.value })}
        >
          <option value="">Anything</option>
          {SOURCES.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Select>
      </Field>
      <Field id={`${id}-from`} label="From">
        <Input
          id={`${id}-from`}
          type="date"
          value={value.from}
          max={value.to || undefined}
          onChange={(event) => onChange({ from: event.target.value })}
        />
      </Field>
      <Field id={`${id}-to`} label="To">
        <Input
          id={`${id}-to`}
          type="date"
          value={value.to}
          min={value.from || undefined}
          onChange={(event) => onChange({ to: event.target.value })}
        />
      </Field>
      {onClear ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="justify-self-start"
          onClick={onClear}
        >
          Clear filters
        </Button>
      ) : null}
    </search>
  )
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {children}
    </div>
  )
}

function EntriesTable({ entries }: { entries: ActivityEntry[] }) {
  return (
    // On a phone the first two columns move under the action, and the fixed layout wraps or
    // shortens long names instead of widening the table.
    <Table className="table-fixed md:table-auto">
      <TableHeader className="hidden md:table-header-group">
        <TableRow className="hover:bg-transparent">
          <TableHead>Time</TableHead>
          <TableHead>Who</TableHead>
          <TableHead>What</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => (
          <TableRow key={entry.id} data-testid="activity-entry">
            <TableCell className="hidden w-px whitespace-nowrap align-top font-mono text-xs leading-5 tabular-nums text-muted-foreground md:table-cell">
              <Time value={entry.createdAt} />
            </TableCell>
            <TableCell className="hidden w-52 max-w-52 align-top md:table-cell">
              <Actor entry={entry} />
            </TableCell>
            <TableCell className="align-top [overflow-wrap:anywhere]">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-medium">{entry.label}</span>
                <OutcomeBadge entry={entry} />
              </div>
              <Subject entry={entry} />
              <div className="mt-1 text-xs text-muted-foreground md:hidden">
                <Actor entry={entry} />
                <Time value={entry.createdAt} />
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

function Time({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value}>
      {TIME_FORMAT.format(new Date(value))}
    </time>
  )
}

function actorName(entry: ActivityEntry): string {
  if (entry.actorName) return entry.actorName
  if (entry.source === 'system') return 'Durabull'
  return entry.source === 'slack' ? 'Someone in Slack' : 'Unknown'
}

function Actor({ entry }: { entry: ActivityEntry }) {
  const name = actorName(entry)
  const through = [
    entry.source === 'app' || entry.source === 'system' ? null : entry.sourceLabel,
    entry.clientName,
  ].filter(Boolean)
  return (
    <div className="min-w-0">
      <p className="truncate" title={name}>
        {name}
      </p>
      {through.length > 0 ? (
        <p className="truncate text-xs text-muted-foreground" title={through.join(' · ')}>
          {through.join(' · ')}
        </p>
      ) : null}
    </div>
  )
}

function OutcomeBadge({ entry }: { entry: ActivityEntry }) {
  if (entry.outcome === 'refused') return <Badge variant="warning">Refused</Badge>
  if (entry.outcome !== 'failed') return null
  // For entries about the log itself the number is what failed, not what worked.
  const isPartly = entry.count && !entry.action.startsWith('activity.')
  return <Badge variant="destructive">{isPartly ? 'Partly failed' : 'Failed'}</Badge>
}

/** What the number of an entry counts. */
function countedUnit(action: string): [one: string, many: string] {
  if (/^(queue|job)\./.test(action)) return ['job', 'jobs']
  if (action.startsWith('alert.')) return ['incident', 'incidents']
  if (action.startsWith('redis_key.')) return ['key', 'keys']
  if (action.startsWith('activity.')) return ['action', 'actions']
  return ['item', 'items']
}

function facts({ action, count, detail, targetId }: ActivityEntry): string[] {
  const [one, many] = countedUnit(action)
  // "1 job" says nothing next to the job's own id.
  const showCount = count !== null && !(count === 1 && targetId)
  return [
    showCount ? `${count.toLocaleString()} ${count === 1 ? one : many}` : null,
    detail?.failed ? `${detail.failed.toLocaleString()} failed` : null,
    detail?.unfinished ? `${detail.unfinished.toLocaleString()} not finished` : null,
    detail?.from && detail.to ? `${detail.from} → ${detail.to}` : (detail?.to ?? detail?.from),
    detail?.statuses?.length ? `status ${detail.statuses.join(', ')}` : null,
    detail?.changed?.length ? `changed ${detail.changed.join(', ')}` : null,
  ].filter((fact): fact is string => Boolean(fact))
}

function Subject({ entry }: { entry: ActivityEntry }) {
  // The name says more than the id; the id is what a job, key or scheduler is known by.
  const usesId = /^(job|scheduler|redis_key)\./.test(entry.action)
  const item = usesId
    ? [entry.targetId, entry.targetName].filter(Boolean).join(' · ')
    : (entry.targetName ?? entry.targetId)
  const places = [
    ['Item', item],
    ['Queue', entry.queueName],
    ['Connection', entry.connectionName ?? entry.connectionId],
  ].filter(([, value]) => Boolean(value))
  const extra = facts(entry)
  if (places.length === 0 && extra.length === 0) return null
  return (
    <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs leading-5 text-muted-foreground">
      {places.map(([label, value]) => (
        <span key={label}>
          {label} <span className="font-mono text-foreground">{value}</span>
        </span>
      ))}
      {extra.map((fact) => (
        <span key={fact}>{fact}</span>
      ))}
    </div>
  )
}

function LoadingRows({ bare = false }: { bare?: boolean }) {
  const rows = (
    <div className="divide-y" aria-hidden data-testid="activity-loading">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex h-14 items-center gap-6 px-4">
          <Skeleton className="hidden h-3.5 w-36 md:block" />
          <Skeleton className="hidden h-3.5 w-28 md:block" />
          <Skeleton className="h-3.5 w-52" />
        </div>
      ))}
    </div>
  )
  return bare ? rows : <Panel>{rows}</Panel>
}
