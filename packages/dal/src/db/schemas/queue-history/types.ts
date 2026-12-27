import type { queueHistory } from './schema'

export type QueueHistoryRow = typeof queueHistory.$inferSelect
export type NewQueueHistoryRow = typeof queueHistory.$inferInsert
