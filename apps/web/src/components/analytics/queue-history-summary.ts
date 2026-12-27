import type { QueueHistoryPoint } from './queue-history-types'

export type QueueHistoryMetric = Exclude<keyof QueueHistoryPoint, 'capturedAt' | 'sampleCount'>

export interface QueueHistorySummary {
  average: number | null
  peak: number | null
  /** Change of the average in percent, or null when there is nothing to compare with. */
  changePercent: number | null
}

/**
 * Average and peak of one metric. The change only counts buckets that both periods know, so that
 * a gap in one of them does not look like a rise or a fall.
 */
export function summarizeQueueHistory(
  series: QueueHistoryPoint[],
  previous: QueueHistoryPoint[] | null,
  metric: QueueHistoryMetric
): QueueHistorySummary {
  let sum = 0
  let count = 0
  let peak: number | null = null
  let pairedNow = 0
  let pairedBefore = 0
  series.forEach((point, index) => {
    const value = point[metric]
    if (value === null) return
    sum += value
    count += 1
    peak = Math.max(peak ?? value, value)
    const before = previous?.[index]?.[metric] ?? null
    if (before === null) return
    pairedNow += value
    pairedBefore += before
  })
  return {
    average: count > 0 ? sum / count : null,
    peak,
    changePercent: pairedBefore > 0 ? ((pairedNow - pairedBefore) / pairedBefore) * 100 : null,
  }
}

export function formatQueueAge(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3_600) return `${roundSmall(seconds / 60)}m`
  if (seconds < 86_400) return `${roundSmall(seconds / 3_600)}h`
  return `${roundSmall(seconds / 86_400)}d`
}

/** One decimal below ten, so that neighbouring axis labels differ. */
function roundSmall(value: number): number {
  return value < 10 ? Math.round(value * 10) / 10 : Math.round(value)
}

const COMPACT_FORMATTER = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
})

export function formatQueueCount(value: number): string {
  return COMPACT_FORMATTER.format(value)
}
