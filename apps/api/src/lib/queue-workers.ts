import { CONNECTOR_REDIS_HOST } from '@durabull/utils/connector-url'
import type { Queue } from 'bullmq'

type RedisClientEntry = Record<string, string>

interface DatabaseClient {
  options?: { db?: number; host?: string }
  select?: (database: number) => Promise<unknown>
}

/** What the server said about the database in an address. It does not change while a client lives. */
const refusedDatabase = new WeakMap<DatabaseClient, boolean>()

/**
 * Some servers offer database 0 only, as those in cluster mode do. ioredis then reports an error and
 * goes on in database 0, just like the customer's workers, while its options keep the other number.
 */
async function isDatabaseRefused(client: DatabaseClient, database: number): Promise<boolean> {
  const known = refusedDatabase.get(client)
  if (known !== undefined) return known
  if (!client.select) return false
  try {
    await client.select(database)
    refusedDatabase.set(client, false)
    return false
  } catch (error) {
    // Anything else, such as a lost connection, says nothing about the database.
    const isRefused = error instanceof Error && /^(ERR|NOPERM)\b/.test(error.message)
    if (isRefused) refusedDatabase.set(client, true)
    return isRefused
  }
}

/**
 * The numbered database a client works in. Null behind a private connector: that chooses the database
 * itself, in the customer's network, and nothing here knows which one it is.
 */
export async function databaseOf(client: DatabaseClient | undefined): Promise<number | null> {
  if (client?.options?.host === CONNECTOR_REDIS_HOST) return null
  // A Redis Cluster has only database 0, and its client has no option for it. An address such as
  // `redis://host/bullmq` leads to `NaN`, and there too.
  const database = Number(client?.options?.db) || 0
  if (!client || database === 0) return database
  return (await isDatabaseRefused(client, database)) ? 0 : database
}

/**
 * BullMQ finds the clients of a queue by name in `CLIENT LIST`, which covers every numbered database
 * of the server, so those of a queue with the same name in another database would count here too.
 */
async function clientsInDatabase(
  queue: Pick<Queue, 'client'>,
  clients: Promise<RedisClientEntry[]>
): Promise<RedisClientEntry[]> {
  const [entries, client] = await Promise.all([clients, queue.client])
  const database = await databaseOf(client as DatabaseClient)
  return entries
    .filter((entry) => database === null || Number(entry.db ?? database) === database)
    .map(hideSocketPath)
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
