/**
 * From here on the axis shows dates. Well above a day, because a 24-hour range comes out a little
 * longer: a live one grows by seconds, and whole buckets at both ends add up to two hours.
 */
const MULTI_DAY_RANGE_MS = 36 * 60 * 60 * 1000

export function formatRedisHealthChartTick(value: number, rangeDurationMs: number) {
  if (rangeDurationMs >= MULTI_DAY_RANGE_MS) {
    return new Date(value).toLocaleDateString([], { month: 'short', day: 'numeric' })
  }
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export interface TimeAxisSpec {
  rangeDurationMs: number
  ticks?: number[]
}

export function timeAxisFor(data: { timestamp: number }[], bucketMinutes: number): TimeAxisSpec {
  const rangeDurationMs = Math.max(
    0,
    (data.at(-1)?.timestamp ?? 0) -
      (data[0]?.timestamp ?? 0) +
      (data.length > 1 ? bucketMinutes * 60_000 : 0)
  )
  // Multi-day ranges label the axis by date, so tick once per day instead of
  // repeating the same date on every tick.
  return {
    rangeDurationMs,
    ticks: rangeDurationMs >= MULTI_DAY_RANGE_MS ? firstTimestampPerDay(data) : undefined,
  }
}

function firstTimestampPerDay(data: { timestamp: number }[]) {
  const ticks: number[] = []
  let previousDay: string | null = null
  for (const point of data) {
    const day = new Date(point.timestamp).toDateString()
    if (day !== previousDay) {
      ticks.push(point.timestamp)
      previousDay = day
    }
  }
  return ticks
}
