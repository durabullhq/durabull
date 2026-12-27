import type { api, InferResponseType } from '@/lib/api'

type QueueHistoryEndpoint = (typeof api.c)[':connectionId']['metrics']['queue-history']['$get']

/** The same shape for one queue and for all queues of a connection. */
export type QueueHistoryResponse = InferResponseType<QueueHistoryEndpoint, 200>
export type QueueHistoryPoint = QueueHistoryResponse['series'][number]
