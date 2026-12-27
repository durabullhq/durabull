import type { ChartConfig } from '@/components/ui/chart'
import { ChartEmptyState, ChartPanel } from './chart-panel'
import { SERIES_COLOR } from './chart-series'
import { formatQueueAge, formatQueueCount, type QueueHistoryMetric } from './queue-history-summary'
import type { QueueHistoryPoint, QueueHistoryResponse } from './queue-history-types'
import { type TimeAxisSpec, timeAxisFor } from './redis-health-chart-format'
import { LineMetricChart } from './redis-health-charts'

interface HistoryChartSpec {
  title: string
  meta: string
  hint: string
  lines: { metric: QueueHistoryMetric; label: string; color: string }[]
  /** The line that gets an earlier counterpart. One per chart keeps it readable. */
  compared: QueueHistoryMetric
  format: (value: number) => string
  /** Shorter form for the axis, where a unit does not fit. */
  formatTick?: (value: number) => string
  emptyTitle: string
  emptyDescription: string
}

const formatRate = (value: number) => `${formatQueueCount(value)}/min`

const DEPTH_CHART: HistoryChartSpec = {
  title: 'Backlog',
  meta: 'jobs · peak per bucket',
  hint: 'Highest sampled number of waiting (including paused and prioritized), delayed and active jobs per bucket. Peaks between two samples are not seen.',
  lines: [
    { metric: 'waiting', label: 'Waiting', color: SERIES_COLOR.waiting },
    { metric: 'delayed', label: 'Delayed', color: SERIES_COLOR.delayed },
    { metric: 'active', label: 'Active', color: SERIES_COLOR.active },
  ],
  compared: 'waiting',
  format: formatQueueCount,
  emptyTitle: 'No backlog samples',
  emptyDescription: 'Nothing was recorded in this range.',
}

const THROUGHPUT_CHART: HistoryChartSpec = {
  title: 'Throughput',
  meta: 'jobs/min · average per bucket',
  hint: 'Jobs added, completed and failed per minute. Added counts every add call, including duplicates that BullMQ ignored.',
  lines: [
    { metric: 'addedPerMinute', label: 'Added/min', color: 'var(--color-chart-2)' },
    { metric: 'completedPerMinute', label: 'Completed/min', color: SERIES_COLOR.completed },
    { metric: 'failedPerMinute', label: 'Failed/min', color: SERIES_COLOR.failed },
  ],
  compared: 'completedPerMinute',
  format: formatRate,
  formatTick: formatQueueCount,
  emptyTitle: 'No throughput yet',
  emptyDescription: 'Rates need two samples in a row, so they start about five minutes later.',
}

const AGE_CHART: HistoryChartSpec = {
  title: 'Oldest waiting job',
  meta: 'age · peak per bucket',
  hint: 'How long the next job in line had been ready to run. Not known when only prioritized jobs are waiting.',
  lines: [
    {
      metric: 'oldestWaitingSeconds',
      label: 'Oldest waiting',
      color: 'var(--color-chart-3)',
    },
  ],
  compared: 'oldestWaitingSeconds',
  format: formatQueueAge,
  emptyTitle: 'No waiting jobs seen',
  emptyDescription: 'No sample in this range found a waiting job whose age is known.',
}

const FAILED_CHART: HistoryChartSpec = {
  title: 'Failed jobs in Redis',
  meta: 'jobs · peak per bucket',
  hint: 'Failed jobs that Redis still keeps. Retrying, removing or removeOnFail lowers it.',
  lines: [{ metric: 'failed', label: 'Failed', color: SERIES_COLOR.failed }],
  compared: 'failed',
  format: formatQueueCount,
  emptyTitle: 'No samples',
  emptyDescription: 'Nothing was recorded in this range.',
}

const CHARTS = [DEPTH_CHART, THROUGHPUT_CHART, AGE_CHART, FAILED_CHART]

export function QueueHistoryCharts({ data }: { data: QueueHistoryResponse }) {
  const { series, previous, range } = data
  const earlier = previous.available ? previous.series : null
  const axis = timeAxisFor(
    series.map((point) => ({ timestamp: Date.parse(point.capturedAt) })),
    range.bucketMinutes
  )
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {CHARTS.map((chart) => (
        <HistoryChart
          key={chart.title}
          chart={chart}
          series={series}
          earlier={earlier}
          offsetDays={previous.offsetDays}
          axis={axis}
        />
      ))}
    </div>
  )
}

function isKnown(points: QueueHistoryPoint[], metric: QueueHistoryMetric): boolean {
  return points.some((point) => point[metric] !== null)
}

function HistoryChart({
  chart,
  series,
  earlier,
  offsetDays,
  axis,
}: {
  chart: HistoryChartSpec
  series: QueueHistoryPoint[]
  earlier: QueueHistoryPoint[] | null
  offsetDays: number
  axis: TimeAxisSpec
}) {
  // A line that cannot be known at all would only leave a name in the legend.
  const lines = chart.lines.filter((line) => isKnown(series, line.metric))
  // Without completed jobs (removeOnComplete), the added ones still show the rhythm of the week.
  const compared = lines.find((line) => line.metric === chart.compared) ?? lines[0]
  const showEarlier =
    earlier !== null && compared !== undefined && isKnown(earlier, compared.metric)

  const data = series.map((point, index) => ({
    ...point,
    timestamp: Date.parse(point.capturedAt),
    earlier: showEarlier ? (earlier[index]?.[compared.metric] ?? null) : null,
  }))
  const lonePoint = (key: QueueHistoryMetric | 'earlier') => (index: number) =>
    (data[index - 1]?.[key] ?? null) === null && (data[index + 1]?.[key] ?? null) === null

  const config: ChartConfig = Object.fromEntries(
    lines.map((line) => [line.metric, { label: line.label, color: line.color }])
  )
  if (showEarlier) {
    config.earlier = {
      label: `${compared.label}, ${offsetDays} days earlier`,
      // The strongest ink: far from every series in lightness, not only in hue, in both themes.
      color: 'var(--color-foreground)',
    }
  }

  return (
    <ChartPanel title={chart.title} meta={chart.meta} hint={chart.hint}>
      {lines.length === 0 ? (
        <ChartEmptyState title={chart.emptyTitle} description={chart.emptyDescription} />
      ) : (
        <LineMetricChart
          config={config}
          data={data}
          axis={axis}
          formatTick={chart.formatTick ?? chart.format}
          formatValue={chart.format}
          lines={[
            ...lines.map((line) => ({
              dataKey: line.metric,
              color: `var(--color-${line.metric})`,
              isLonePoint: lonePoint(line.metric),
            })),
            ...(showEarlier
              ? [
                  {
                    dataKey: 'earlier',
                    color: 'var(--color-earlier)',
                    dashed: true,
                    isLonePoint: lonePoint('earlier'),
                  },
                ]
              : []),
          ]}
        />
      )}
    </ChartPanel>
  )
}
