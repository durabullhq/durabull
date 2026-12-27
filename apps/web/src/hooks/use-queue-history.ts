import { useQuery } from '@tanstack/react-query'
import type { QueueHistoryResponse } from '@/components/analytics/queue-history-types'
import { fetchApi } from '@/lib/api'

/** New points arrive every five minutes, so there is no need to ask as often as for live counts. */
const REFRESH_MS = 60_000

/** Recorded history of one queue, or of the whole connection without a queue name. */
export function useQueueHistory({
  connectionId,
  queueName,
  windowMinutes,
  compare,
}: {
  connectionId: string
  queueName?: string
  windowMinutes: number
  compare: boolean
}) {
  return useQuery({
    queryKey: ['queue-history', connectionId, queueName ?? null, windowMinutes, compare],
    queryFn: () => {
      const params = new URLSearchParams({
        windowMinutes: String(windowMinutes),
        compare: String(compare),
      })
      const path =
        queueName === undefined
          ? 'metrics/queue-history'
          : `queues/${encodeURIComponent(queueName)}/history`
      return fetchApi<QueueHistoryResponse>(`/api/c/${connectionId}/${path}?${params}`)
    },
    // Keeps the chart while the range changes, but never shows one queue's history for another.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[1] === connectionId &&
      previousQuery.queryKey[2] === (queueName ?? null)
        ? previousData
        : undefined,
    refetchInterval: REFRESH_MS,
    enabled: connectionId !== '',
  })
}
