import type { Queue } from 'bullmq'

type RedisClientEntry = Record<string, string>

/**
 * BullMQ finds the clients of a queue by name in `CLIENT LIST`, which covers every numbered database
 * of the server, so those of a queue with the same name in another database would count here too.
 */
async function clientsInDatabase(
  queue: Pick<Queue, 'client'>,
  clients: Promise<RedisClientEntry[]>
): Promise<RedisClientEntry[]> {
  const [entries, client] = await Promise.all([clients, queue.client])
  // A Redis Cluster has only database 0, and its client has no option for it. An address such as
  // `redis://host/bullmq` leads to `NaN`, and there too.
  const database = Number((client as { options?: { db?: number } } | undefined)?.options?.db) || 0
  return entries.filter((entry) => Number(entry.db ?? database) === database).map(hideSocketPath)
}

/** On a socket both addresses are a path on the server, which is nobody's business. */
function hideSocketPath(entry: RedisClientEntry): RedisClientEntry {
  const shown = { ...entry }
  for (const field of ['addr', 'laddr']) {
    if (shown[field]?.startsWith('/')) shown[field] = 'local socket'
  }
  return shown
}

/** The workers of a queue. */
export function listQueueWorkers(
  queue: Pick<Queue, 'getWorkers' | 'client'>
): Promise<RedisClientEntry[]> {
  return clientsInDatabase(queue, queue.getWorkers())
}

/** Clients that listen to the events of a queue. */
export function listQueueEventClients(
  queue: Pick<Queue, 'getQueueEvents' | 'client'>
): Promise<RedisClientEntry[]> {
  return clientsInDatabase(queue, queue.getQueueEvents())
}
