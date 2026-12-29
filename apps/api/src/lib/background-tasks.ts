import type { BackgroundFence } from '@durabull/dal'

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

/**
 * Timers must be stopped before draining. Rejects on timeout so callers can
 * log the incomplete drain and still close the database cleanly.
 */
export async function drainBackgroundTasks(timeoutMs = 3_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      (async () => {
        // Twice, because the work that is finished in between can leave something for a hook.
        for (let round = 0; round < 2; round++) {
          await Promise.all([...shutdownHooks].map((hook) => hook()))
          await backgroundWorkSettled()
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out draining in-flight work')), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Resolves when no tracked work is left. Wait with a limit of your own. */
export async function backgroundWorkSettled(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending])
}

export interface BackgroundOwnershipDeps {
  syncStoredEnforcement: () => Promise<number>
  startAlertMonitor: () => void
  startRedisHealthCleanupJob: () => void
  startActivityCleanupJob: () => void
  startBillingLifecycle: () => void
  startTelemetryHeartbeat: () => void
  startWeeklyEmail: () => void
  log?: (message: string) => void
}

/**
 * Only the single background owner reconciles stored billing enforcement and
 * starts periodic loops. Standby/preview instances sharing a production
 * database must skip all startup reconciliation writes and background timers.
 */
export async function startBackgroundOwnership(
  backgroundEnabled: boolean,
  deps: BackgroundOwnershipDeps
): Promise<{ started: boolean; relaxedEnforcement: number }> {
  const log = deps.log ?? console.log
  if (!backgroundEnabled) {
    log('[background] Disabled for standby/preview; foreground APIs remain enabled.')
    return { started: false, relaxedEnforcement: 0 }
  }

  const relaxedEnforcement = await deps.syncStoredEnforcement()
  if (relaxedEnforcement > 0) {
    log(`[billing] Stopped enforcing plan limits for ${relaxedEnforcement} organization(s)`)
  }
  deps.startAlertMonitor()
  deps.startRedisHealthCleanupJob()
  deps.startActivityCleanupJob()
  deps.startBillingLifecycle()
  deps.startTelemetryHeartbeat()
  deps.startWeeklyEmail()
  return { started: true, relaxedEnforcement }
}

interface BackgroundOwner {
  isCurrent: () => boolean
  fence: () => BackgroundFence
}

let owner: BackgroundOwner | null = null
let stopping = false

/** Makes background work depend on a lease. Without one, this process always owns it. */
export function setBackgroundOwner(next: BackgroundOwner | null): void {
  owner = next
  stopping = false
}

/** From now on background work ends at its next checkpoint instead of starting more. */
export function stopBackgroundWork(): void {
  stopping = true
}

/**
 * Checkpoint for background work: ask before each connection, queue, delivery or organization.
 * False once the process shuts down or its lease is gone.
 */
export function mayContinueBackgroundWork(): boolean {
  return !stopping && (owner?.isCurrent() ?? true)
}

/** Passed to claiming statements, so the database refuses a process that lost its lease. */
export function backgroundFence(): BackgroundFence | null {
  return owner?.fence() ?? null
}

export interface GracefulShutdownDeps {
  stopLoops: () => void
  drain: (timeoutMs: number) => Promise<void>
  /** What is still in memory after draining, by name. It is lost, so it is logged. */
  unwritten?: () => Record<string, number>
  /** Hands the background jobs on. `drained` is false while some of their work still runs. */
  releaseOwnership?: (drained: boolean) => Promise<void>
  shutdownAnalytics: () => Promise<void>
  closeDb: () => Promise<void>
  drainTimeoutMs?: number
  analyticsTimeoutMs?: number
  log?: (message: string) => void
  warn?: (message: string, error?: unknown) => void
}

async function runBounded(task: () => Promise<void>, timeoutMs: number, label: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      task(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out ${label}`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Stops loops, drains in-flight work within a bounded budget, flushes
 * analytics, and always closes the database (protecting PGlite/desktop from
 * SIGKILL corruption even when a remote Redis poll hangs).
 */
export async function runGracefulShutdown(deps: GracefulShutdownDeps): Promise<{ clean: boolean }> {
  const log = deps.log ?? console.log
  const warn = deps.warn ?? console.warn
  let clean = true

  try {
    deps.stopLoops()

    let drained = false
    try {
      await deps.drain(deps.drainTimeoutMs ?? 3_000)
      drained = true
      log('[shutdown] Background and HTTP work drained.')
    } catch (error) {
      clean = false
      warn('[shutdown] Proceeding to database close after drain timeout:', error)
    }

    for (const [name, count] of Object.entries(deps.unwritten?.() ?? {})) {
      if (count > 0) warn(`[shutdown] Lost ${count} ${name} that could not be written in time.`)
    }

    try {
      await runBounded(async () => deps.releaseOwnership?.(drained), 2_000, 'job lease release')
    } catch (error) {
      clean = false
      warn('[shutdown] The job lease was not released and has to run out:', error)
    }

    try {
      await runBounded(deps.shutdownAnalytics, deps.analyticsTimeoutMs ?? 1_000, 'analytics flush')
    } catch (error) {
      clean = false
      warn('[shutdown] Analytics shutdown failed or timed out:', error)
    }
  } finally {
    log('[shutdown] Closing database...')
    await deps.closeDb()
    log('[shutdown] Database closed cleanly.')
  }

  return { clean }
}
