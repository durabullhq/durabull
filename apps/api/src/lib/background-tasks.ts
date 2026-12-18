const pending = new Set<Promise<unknown>>()
const shutdownHooks = new Set<() => void | Promise<void>>()

/** Track work that must finish before its database pool is closed. */
export function trackBackgroundTask<T>(task: () => Promise<T>): Promise<T> {
  const work = Promise.resolve().then(task)
  pending.add(work)
  void work.then(
    () => pending.delete(work),
    () => pending.delete(work)
  )
  return work
}

export function onServerShutdown(hook: () => void | Promise<void>) {
  shutdownHooks.add(hook)
}

/** Timers must be stopped before draining. A timeout aborts shutdown without closing the DB early. */
export async function drainBackgroundTasks(timeoutMs = 10_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      (async () => {
        await Promise.all([...shutdownHooks].map((hook) => hook()))
        while (pending.size) await Promise.allSettled([...pending])
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out draining in-flight work')), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
