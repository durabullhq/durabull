import { Link } from '@tanstack/react-router'
import { AlertCircle, CheckCircle2, RefreshCw } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { PlanBadge } from '@/components/billing/plan-access'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useEntitlement } from '@/hooks/use-entitlement'
import { type FailedJobGroup, useFailedJobGroups, useRetryFailedJobGroup } from '@/hooks/use-queues'
import { isPlanDenial } from '@/lib/api'
import { requestUpgrade } from '@/lib/billing'
import { countJobs, describeRetryResult, splitLongReason } from '@/lib/failed-job-groups'
import { cn, formatDate, formatNumber, getTimezoneAbbreviation } from '@/lib/utils'

const NO_REASON = 'No failure reason recorded'

/** Kept from the listing the person saw: a refresh behind the dialog must not change the request. */
interface ConfirmedRetry {
  group: FailedJobGroup
  limited: boolean
}

interface FailedJobGroupsProps {
  orgSlug: string
  connectionId: string
  queueName: string
  isPaused?: boolean
  /** False for viewers, who may look but not retry. */
  canRetry?: boolean
}

/** The failed jobs of a queue by cause, so that a fixed cause can be retried on its own. */
export function FailedJobGroups({
  orgSlug,
  connectionId,
  queueName,
  isPaused = false,
  canRetry = true,
}: FailedJobGroupsProps) {
  const { data, error, isFetching, refetch } = useFailedJobGroups(queueName)
  const retryMutation = useRetryFailedJobGroup()
  const [confirming, setConfirming] = useState<ConfirmedRetry | null>(null)
  const bulkPlan = useEntitlement().feature('jobs.bulk_recovery').requiredPlan
  const timezone = getTimezoneAbbreviation()

  const requestRetry = (group: FailedJobGroup) => {
    if (bulkPlan && group.count > 1) {
      requestUpgrade('jobs.bulk_recovery')
      return
    }
    if (data) setConfirming({ group, limited: data.limited })
  }

  const confirmRetry = () => {
    if (!confirming || retryMutation.isPending) return
    retryMutation.mutate(
      { queueName, group: confirming.group },
      {
        onSuccess: (result) => {
          const { tone, title, description } = describeRetryResult(result)
          toast[tone](title, { description })
        },
        onError: (retryError) => {
          if (isPlanDenial(retryError)) return
          toast.error("Couldn't confirm the retry", {
            description: `${retryError.message} Some jobs may have been retried; the list is refreshed.`,
          })
        },
        onSettled: () => setConfirming(null),
      }
    )
  }

  const refreshButton = (label: string) => (
    <Button variant="outline" size="xs" onClick={() => void refetch()} disabled={isFetching}>
      <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} aria-hidden="true" />
      {label}
    </Button>
  )

  let summary: ReactNode
  if (!data) {
    summary = error ? 'Failed jobs unavailable' : 'Reading failed jobs…'
  } else if (data.limited) {
    summary = (
      <>
        Newest <Count value={data.examined} /> of <Count value={data.total} /> failed jobs examined.
        Older ones are not counted.
      </>
    )
  } else {
    summary = (
      <>
        <Count value={data.examined} /> failed {data.examined === 1 ? 'job' : 'jobs'} examined
      </>
    )
  }

  return (
    <>
      <div className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-3 py-1 text-xs text-muted-foreground">
        <output>
          {summary}
          {data && error ? (
            <span className="text-status-danger"> Refresh failed: {error.message}</span>
          ) : null}
        </output>
        {data ? refreshButton('Refresh') : null}
      </div>

      <div className="overflow-x-auto md:min-h-0 md:flex-1 md:overflow-auto" aria-busy={isFetching}>
        {!data && error ? (
          <EmptyState
            size="inline"
            icon={AlertCircle}
            tone="danger"
            title="Couldn't group failed jobs"
            description={error.message}
            actions={refreshButton('Try again')}
          />
        ) : data && data.groups.length === 0 ? (
          <EmptyState
            size="inline"
            icon={CheckCircle2}
            tone="success"
            title="No failed jobs"
            description="When jobs fail, their errors are grouped here by cause."
          />
        ) : (
          <table className="w-full caption-bottom text-[13px]">
            <caption className="sr-only">Failed jobs grouped by error</caption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-full">Error</TableHead>
                <TableHead className="text-right">Jobs</TableHead>
                <TableHead className="hidden xl:table-cell">First seen ({timezone})</TableHead>
                <TableHead className="hidden lg:table-cell">Last seen ({timezone})</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data
                ? data.groups.map((group) => (
                    <GroupRow
                      key={group.id}
                      group={group}
                      orgSlug={orgSlug}
                      connectionId={connectionId}
                      queueName={queueName}
                      lockedPlan={
                        bulkPlan && group.count > 1 ? <PlanBadge plan={bulkPlan} /> : null
                      }
                      canRetry={canRetry}
                      disabled={retryMutation.isPending}
                      onRetry={() => requestRetry(group)}
                    />
                  ))
                : Array.from({ length: 5 }).map((_, i) => (
                    <TableRow key={i} className="hover:bg-transparent">
                      <TableCell colSpan={5} className="h-14">
                        <Skeleton className="h-3.5 w-full" />
                      </TableCell>
                    </TableRow>
                  ))}
              {data && data.rest.groups > 0 ? (
                <TableRow className="text-muted-foreground hover:bg-transparent">
                  <TableCell>
                    {formatNumber(data.rest.groups)} more{' '}
                    {data.rest.groups === 1 ? 'error' : 'errors'} not listed
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">
                    {formatNumber(data.rest.jobs)}
                  </TableCell>
                  <TableCell className="hidden xl:table-cell" />
                  <TableCell className="hidden lg:table-cell" />
                  <TableCell />
                </TableRow>
              ) : null}
            </TableBody>
          </table>
        )}
      </div>

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null)
        }}
        title={confirming ? `Retry ${countJobs(confirming.group.count)}?` : 'Retry jobs?'}
        description={
          confirming ? (
            <>
              <span className="mb-2 block max-h-32 overflow-y-auto break-words rounded-md bg-muted px-2 py-1.5 font-mono text-xs text-foreground">
                {confirming.group.pattern ?? NO_REASON}
              </span>
              {confirming.group.example.reason !== confirming.group.pattern ? (
                <span className="mb-2 block">
                  Parts shown as <span className="font-mono text-xs">{'<…>'}</span> can differ from
                  job to job. The newest job failed with:
                  <span className="mt-1 block max-h-32 overflow-y-auto break-words rounded-md bg-muted px-2 py-1.5 font-mono text-xs text-foreground">
                    {confirming.group.example.reason}
                  </span>
                </span>
              ) : null}
              Every <span className="break-all font-mono text-xs">{confirming.group.jobName}</span>{' '}
              job listed with this error runs again with its stored data. If the cause is not fixed,
              they will fail again.
              {isPaused ? ' The queue is paused, so they wait until you resume it.' : ''}
              {confirming.limited ? ' Older failed jobs that were not examined stay failed.' : ''}
            </>
          ) : null
        }
        confirmLabel={retryMutation.isPending ? 'Retrying…' : 'Retry these'}
        isConfirming={retryMutation.isPending}
        onConfirm={confirmRetry}
      />
    </>
  )
}

function Count({ value }: { value: number }) {
  return <span className="font-mono tabular-nums text-foreground">{formatNumber(value)}</span>
}

function GroupRow({
  group,
  orgSlug,
  connectionId,
  queueName,
  lockedPlan,
  canRetry,
  disabled,
  onRetry,
}: {
  group: FailedJobGroup
  orgSlug: string
  connectionId: string
  queueName: string
  lockedPlan: ReactNode
  canRetry: boolean
  disabled: boolean
  onRetry: () => void
}) {
  const jobName = group.jobName || 'unnamed'
  const [reasonStart, reasonEnd] = splitLongReason(group.pattern ?? NO_REASON)
  return (
    <TableRow>
      <TableCell className="w-full max-w-0">
        <p
          className={cn(
            'break-words',
            group.pattern ? 'text-status-danger' : 'text-muted-foreground'
          )}
          title={group.example.reason ?? undefined}
        >
          <span className="line-clamp-2">{reasonStart}</span>
          {reasonEnd ? <span className="block truncate"> {reasonEnd}</span> : null}
        </p>
        <p className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-3 text-xs text-muted-foreground">
          <span className="max-w-full truncate font-mono text-foreground" title={jobName}>
            {jobName}
          </span>
          <Link
            to="/$orgSlug/c/$connectionId/queues/$queueName/jobs/$jobId"
            params={{ orgSlug, connectionId, queueName, jobId: group.example.jobId }}
            search={{}}
            title={group.example.jobId}
            className="max-w-full truncate rounded-sm underline decoration-border-strong underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Newest job <span className="font-mono">{group.example.jobId}</span>
          </Link>
          <span className="lg:hidden">Last seen {formatDate(group.lastSeen)}</span>
        </p>
      </TableCell>
      <TableCell className="text-right font-mono tabular-nums">
        {formatNumber(group.count)}
      </TableCell>
      <TableCell className="hidden whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground xl:table-cell">
        {formatDate(group.firstSeen)}
      </TableCell>
      <TableCell className="hidden whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground lg:table-cell">
        {formatDate(group.lastSeen)}
      </TableCell>
      <TableCell className="pl-0 text-right">
        {canRetry ? (
          <Button
            variant="outline"
            size="xs"
            onClick={onRetry}
            disabled={disabled}
            aria-label={`Retry these: ${countJobs(group.count)} ${jobName}, ${reasonEnd ?? reasonStart}`}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Retry these</span>
            <span className="sm:hidden">Retry</span>
            {lockedPlan}
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  )
}
