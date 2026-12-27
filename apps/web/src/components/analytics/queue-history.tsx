import { requiredPlanForLimit } from '@durabull/api-client/billing'
import { AlertCircle, History, Hourglass } from 'lucide-react'
import { lazy, type ReactNode, Suspense, useState } from 'react'
import { PlanBadge, UpgradeNextStep } from '@/components/billing/plan-access'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Metric, MetricStrip } from '@/components/ui/metric'
import { Panel, SectionHeader } from '@/components/ui/section'
import { Skeleton } from '@/components/ui/skeleton'
import { useQueueHistory } from '@/hooks/use-queue-history'
import { formatNumber } from '@/lib/utils'
import { CHART_HEIGHT_CLASS } from './chart-series'
import {
  formatQueueAge,
  formatQueueCount,
  type QueueHistoryMetric,
  summarizeQueueHistory,
} from './queue-history-summary'
import type { QueueHistoryResponse } from './queue-history-types'

// Recharts is heavy; it loads once there is something to draw.
const QueueHistoryCharts = lazy(() =>
  import('./queue-history-charts').then((module) => ({ default: module.QueueHistoryCharts }))
)

const STRIP_CLASS = 'lg:grid-flow-row lg:grid-cols-3 xl:grid-flow-col xl:grid-cols-none'
const SECTION_TITLE = 'Queue history'
/** Past this many missed samples the newest one no longer describes the present. */
const STALE_AFTER_SAMPLES = 3

const NO_ACCESS =
  'The Redis user of this connection is not allowed to read them. It needs the read commands, EVAL and EVALSHA for the keys of your queues.'

const formatRate = (value: number) => `${formatQueueCount(value)}/min`

const SUMMARY_METRICS: {
  metric: QueueHistoryMetric
  label: string
  format: (value: number) => string
}[] = [
  { metric: 'waiting', label: 'Waiting', format: formatQueueCount },
  { metric: 'active', label: 'Active', format: formatQueueCount },
  { metric: 'addedPerMinute', label: 'Added', format: formatRate },
  { metric: 'completedPerMinute', label: 'Completed', format: formatRate },
  { metric: 'failedPerMinute', label: 'Failed', format: formatRate },
  { metric: 'oldestWaitingSeconds', label: 'Oldest waiting', format: formatQueueAge },
]

/** History that Durabull records itself, for one queue or for a whole connection. */
export function QueueHistory({
  connectionId,
  queueName,
  windowMinutes,
}: {
  connectionId: string
  queueName?: string
  windowMinutes: number
}) {
  const [compare, setCompare] = useState(false)
  const { data, error } = useQueueHistory({ connectionId, queueName, windowMinutes, compare })
  return (
    <QueueHistoryView
      data={data}
      error={error}
      scope={queueName === undefined ? 'connection' : 'queue'}
      compare={compare}
      onCompareChange={setCompare}
    />
  )
}

export function QueueHistoryView({
  data,
  error = null,
  scope,
  compare,
  onCompareChange,
}: {
  data?: QueueHistoryResponse
  error?: Error | null
  scope: 'connection' | 'queue'
  compare: boolean
  onCompareChange: (compare: boolean) => void
}) {
  const description =
    scope === 'queue'
      ? 'Recorded by Durabull every few minutes, whether or not your workers keep metrics.'
      : 'All discovered queues of this connection together, recorded by Durabull every few minutes.'

  if (!data) {
    return (
      <section aria-label={SECTION_TITLE} aria-busy={!error} className="space-y-4">
        <SectionHeader className="mb-3" title={SECTION_TITLE} description={description} />
        {error ? (
          <Panel>
            <EmptyState
              size="inline"
              tone="danger"
              icon={AlertCircle}
              title="Queue history unavailable"
              description={error.message}
            />
          </Panel>
        ) : (
          <ChartsFallback />
        )}
      </section>
    )
  }

  const hasHistory = data.range.sampledBuckets > 0
  return (
    <section aria-label={SECTION_TITLE} className="space-y-4">
      <SectionHeader
        className="mb-3"
        title={SECTION_TITLE}
        description={description}
        actions={
          <>
            <span className="whitespace-nowrap font-mono text-[11px] tabular-nums text-muted-foreground">
              {data.sampleIntervalMinutes}m sampling · {formatBucket(data.range.bucketMinutes)}{' '}
              buckets · {data.retentionDays}d retention
            </span>
            <FreshnessBadge data={data} />
            {hasHistory ? (
              <CompareToggle data={data} compare={compare} onCompareChange={onCompareChange} />
            ) : null}
          </>
        }
      />
      <HistoryNotes data={data} scope={scope} compare={compare} hasHistory={hasHistory} />
      {hasHistory ? (
        <>
          <Summary data={data} />
          <Suspense fallback={<ChartsFallback />}>
            <QueueHistoryCharts data={data} />
          </Suspense>
        </>
      ) : (
        <NoHistory data={data} scope={scope} />
      )}
    </section>
  )
}

function FreshnessBadge({ data }: { data: QueueHistoryResponse }) {
  if (!data.collectionEnabled) return <Badge variant="neutral">Collection off</Badge>
  if (data.latestSampleAt === null) return <Badge variant="neutral">Collecting</Badge>
  if (!data.coverage.readable) return <Badge variant="warning">No access</Badge>
  const ageMs = Date.now() - Date.parse(data.latestSampleAt)
  // A sample carries the time its interval began, so a healthy one is up to two intervals old.
  return ageMs > (STALE_AFTER_SAMPLES + 1) * data.sampleIntervalMinutes * 60_000 ? (
    <Badge variant="warning">Data stale</Badge>
  ) : (
    <Badge variant="success">Live</Badge>
  )
}

function CompareToggle({
  data: { previous },
  compare,
  onCompareChange,
}: {
  data: QueueHistoryResponse
  compare: boolean
  onCompareChange: (compare: boolean) => void
}) {
  // A plan's limit stays clickable and explains itself. The others are facts nobody can buy off.
  const impossible = !previous.available && previous.reason !== 'plan'
  const title =
    !previous.available && previous.reason === 'range'
      ? 'Choose 14 days or less to compare with an earlier period'
      : !previous.available && previous.reason === 'retention'
        ? `Needs ${previous.requiredDays} days of history, more than this deployment keeps`
        : `Show the same weekdays ${previous.offsetDays} days earlier`
  return (
    <Button
      size="xs"
      variant={compare && !impossible ? 'secondary' : 'outline'}
      aria-pressed={compare && !impossible}
      disabled={impossible}
      title={title}
      onClick={() => onCompareChange(!compare)}
    >
      <History className="h-3.5 w-3.5" aria-hidden="true" />
      Compare {previous.offsetDays === 7 ? 'week over week' : 'with 2 weeks earlier'}
      {!previous.available && previous.reason === 'plan' ? (
        <PlanBadge plan={planForDays(previous.requiredDays)} />
      ) : null}
    </Button>
  )
}

function planForDays(days: number) {
  return requiredPlanForLimit('history.redis_health_days', days) ?? 'enterprise'
}

function HistoryNotes({
  data,
  scope,
  compare,
  hasHistory,
}: {
  data: QueueHistoryResponse
  scope: 'connection' | 'queue'
  compare: boolean
  hasHistory: boolean
}) {
  const { previous, coverage, planHistoryDays } = data
  const earlierIsEmpty =
    previous.available &&
    previous.series !== null &&
    previous.series.every((point) => point.sampleCount === 0)
  return (
    <>
      {data.rangeClamped && planHistoryDays ? (
        <Note
          testId="queue-history-clamped"
          title={`Showing the last ${formatDays(planHistoryDays)}.`}
        >
          Your plan includes {formatDays(planHistoryDays)} of history, so the selected range was
          shortened. <UpgradeNextStep plan={planForDays(planHistoryDays + 1)} />
        </Note>
      ) : null}
      {compare && !previous.available && previous.reason === 'plan' ? (
        <Note
          testId="queue-history-compare-locked"
          title={`This comparison needs ${previous.requiredDays} days of history.`}
        >
          Your plan includes {formatDays(planHistoryDays ?? data.retentionDays)}.{' '}
          <UpgradeNextStep plan={planForDays(previous.requiredDays)} />
        </Note>
      ) : null}
      {compare && earlierIsEmpty ? (
        <Note title="Nothing to compare with yet.">
          Durabull has no samples from {previous.offsetDays} days earlier.
        </Note>
      ) : null}
      {hasHistory ? <CountsNote data={data} scope={scope} /> : null}
      {hasHistory && !coverage.readable ? (
        <Note testId="queue-history-no-access" title="New samples are missing.">
          {NO_ACCESS}
        </Note>
      ) : scope === 'connection' &&
        coverage.readable &&
        coverage.sampledQueues < coverage.queueCount ? (
        <Note
          title={`${formatNumber(coverage.sampledQueues)} of ${formatNumber(coverage.queueCount)} queues are recorded.`}
        >
          {coverage.sampledThrough === null
            ? 'The Redis user has no access to the others.'
            : coverage.sampledQueues < coverage.limit
              ? 'This Redis answered too slowly for all of them, so the first ones in name order are recorded.'
              : `Durabull records up to ${formatNumber(coverage.limit)} queues per connection, in name order.`}{' '}
          The totals below leave the others out.
        </Note>
      ) : null}
    </>
  )
}

/** Says why finished jobs are missing, instead of leaving an empty line or a wrong zero. */
function CountsNote({
  data,
  scope,
}: {
  data: QueueHistoryResponse
  scope: 'connection' | 'queue'
}) {
  const affected = [
    { name: 'completed', ...data.completed },
    { name: 'failed', ...data.failed },
  ].filter(({ reason }) => reason === 'untraceable' || reason === 'incomplete')
  if (affected.length === 0) return null
  const names = affected.map(({ name }) => name).join(' and ')
  const none = affected.every(({ status }) => status === 'unavailable')
  const partlyCounted = affected.every(({ reason }) => reason === 'incomplete')
  const { uncountedQueues } = data
  return (
    <Note
      testId="queue-history-counts"
      title={
        none
          ? `The number of ${names} jobs is not known.`
          : `Some ${names} jobs may not be counted.`
      }
    >
      {scope === 'connection' && uncountedQueues > 0
        ? `In ${formatNumber(uncountedQueues)} ${uncountedQueues === 1 ? 'queue' : 'queues'}, more`
        : 'More'}{' '}
      jobs left the queue than{' '}
      {partlyCounted
        ? 'the workers counted, for example because only some of them keep metrics.'
        : 'Redis still has. That is normal when finished jobs are removed (removeOnComplete or removeOnFail).'}{' '}
      <a
        href="https://docs.bullmq.io/guide/metrics"
        target="_blank"
        rel="noreferrer"
        className="font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
      >
        Turn on BullMQ metrics in every worker
      </a>{' '}
      to count them. Failed jobs that Redis keeps are in the chart “Failed jobs in Redis”.
    </Note>
  )
}

function Note({
  title,
  testId,
  children,
}: {
  title: string
  testId?: string
  children: ReactNode
}) {
  return (
    <div
      className="rounded-lg border bg-muted/40 px-3 py-2 text-[13px] leading-5 text-muted-foreground"
      data-testid={testId}
    >
      <span className="font-medium text-foreground">{title}</span> {children}
    </div>
  )
}

function Summary({ data }: { data: QueueHistoryResponse }) {
  const earlier = data.previous.available ? data.previous.series : null
  return (
    <MetricStrip className={STRIP_CLASS}>
      {SUMMARY_METRICS.map(({ metric, label, format }) => {
        const { average, peak, changePercent } = summarizeQueueHistory(data.series, earlier, metric)
        return (
          <Metric
            key={metric}
            label={`${label} · avg`}
            value={average === null ? '—' : format(average)}
            hint={
              average === null || peak === null
                ? 'not available'
                : earlier === null
                  ? `peak ${format(peak)}`
                  : changePercent === null
                    ? 'no earlier value'
                    : `${formatChange(changePercent)} vs ${data.previous.offsetDays}d earlier`
            }
            title={`Average of the ${formatBucket(data.range.bucketMinutes)} buckets in this range`}
          />
        )
      })}
    </MetricStrip>
  )
}

function NoHistory({
  data: { collectionEnabled, coverage, latestSampleAt, sampleIntervalMinutes },
  scope,
}: {
  data: QueueHistoryResponse
  scope: 'connection' | 'queue'
}) {
  let title = 'No history in this range'
  let description =
    scope === 'queue'
      ? `Nothing was recorded for this queue. A new queue shows up within about ${2 * sampleIntervalMinutes} minutes.`
      : 'Nothing was recorded in this range. Paused and disabled connections are not sampled.'
  if (!collectionEnabled) {
    title = 'Queue history is turned off'
    description = 'Set DURABULL_QUEUE_HISTORY_ENABLED to true on this deployment to record it.'
  } else if (!coverage.readable) {
    title = 'Durabull may not read these queues'
    description = NO_ACCESS
  } else if (!coverage.included) {
    title = 'This queue is not recorded'
    description = `The connection has ${formatNumber(coverage.queueCount)} queues. Durabull records the first ${formatNumber(coverage.sampledQueues)} in name order.`
  } else if (latestSampleAt === null) {
    title = 'Collecting queue history'
    description = `The first points appear in about ${sampleIntervalMinutes} minutes, and rates one sample later. Nothing has to be changed in your workers.`
  }
  return (
    <Panel>
      <EmptyState size="inline" icon={Hourglass} title={title} description={description} />
    </Panel>
  )
}

function ChartsFallback() {
  return (
    <div className="grid gap-4 lg:grid-cols-2" aria-busy="true">
      {['backlog', 'throughput', 'age', 'failed'].map((chart) => (
        <Panel key={chart}>
          <div className="flex min-h-10 items-center border-b px-4">
            <Skeleton className="h-4 w-32" />
          </div>
          <div className="px-3 pb-2 pt-3">
            <Skeleton className={CHART_HEIGHT_CLASS} />
          </div>
        </Panel>
      ))}
    </div>
  )
}

function formatDays(days: number): string {
  return days === 1 ? '24 hours' : `${days} days`
}

function formatBucket(minutes: number): string {
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`
}

function formatChange(percent: number): string {
  const rounded = Math.round(percent)
  if (rounded === 0) return '±0%'
  return `${rounded > 0 ? '+' : '−'}${Math.abs(rounded).toLocaleString()}%`
}
