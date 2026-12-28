import type { Queue } from 'bullmq'

/**
 * The workers of a queue. BullMQ finds them by name in `CLIENT LIST`, which covers every numbered
 * database of the server, so a queue of the same name in another database would count here too.
 */
export async function listQueueWorkers(
  queue: Pick<Queue, 'getWorkers' | 'client'>
): Promise<Array<Record<string, string>>> {
  const [workers, client] = await Promise.all([queue.getWorkers(), queue.client])
  // A Redis Cluster has only database 0, and its client has no option for it.
  const database = (client as { options?: { db?: number } } | undefined)?.options?.db ?? 0
  return (
    workers
      .filter((worker) => Number(worker.db ?? database) === database)
      // On a socket there is no address, and the server's own path is nobody's business.
      .map((worker) =>
        worker.addr?.startsWith('/') ? { ...worker, addr: 'local socket' } : worker
      )
  )
}
