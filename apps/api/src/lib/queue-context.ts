import type { Context } from 'hono'
import { getConnectionRedisOptions } from './connection-options'
import { type GetQueueOptions, getQueue } from './redis'

export function getQueueFromContext(c: Context, queueName: string, queueOptions?: GetQueueOptions) {
  return getQueue(
    c.get('connectionId'),
    c.get('connectionUrl'),
    queueName,
    c.get('connectionPrefix'),
    getConnectionRedisOptions(c),
    queueOptions
  )
}
