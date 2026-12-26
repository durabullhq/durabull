import { activityRepository } from '@durabull/dal'
import { env } from '@durabull/env'
import {
  backgroundFence,
  mayContinueBackgroundWork,
  trackBackgroundTask,
} from '../lib/background-tasks'
import { logActivityError } from './recorder'

export const DEFAULT_ACTIVITY_RETENTION_DAYS = 90
const MAX_ACTIVITY_RETENTION_DAYS = 730
const DAY_MS = 24 * 60 * 60 * 1000
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const CLEANUP_BATCH_SIZE = 5_000
/** 100,000 entries an hour, far more than one deployment writes. */
const CLEANUP_MAX_BATCHES = 20

/**
 * The same for every plan. A plan decides who can open the log, not how long it is kept, so a
 * downgrade only hides it and an upgrade shows what already happened.
 */
export function getActivityRetentionDays(): number {
  const days = env.DURABULL_ACTIVITY_RETENTION_DAYS ?? DEFAULT_ACTIVITY_RETENTION_DAYS
  return Math.min(MAX_ACTIVITY_RETENTION_DAYS, Math.max(1, Math.floor(days)))
}

export function activityCutoff(now = new Date()): Date {
  return new Date(now.getTime() - getActivityRetentionDays() * DAY_MS)
}

let timer: ReturnType<typeof setInterval> | null = null
let running = false

export function startActivityCleanupJob(): void {
  if (timer) return
  const run = () => void trackBackgroundTask(pruneActivity)
  timer = setInterval(run, CLEANUP_INTERVAL_MS)
  run()
}

export function stopActivityCleanupJob(): void {
  if (timer) clearInterval(timer)
  timer = null
}

/** What a run does not reach is left for the next hour. */
export async function pruneActivity(): Promise<number> {
  if (running) return 0
  running = true
  let deleted = 0
  try {
    const cutoff = activityCutoff()
    for (let batch = 0; batch < CLEANUP_MAX_BATCHES && mayContinueBackgroundWork(); batch++) {
      const count = await activityRepository.deleteOlderThan(
        cutoff,
        CLEANUP_BATCH_SIZE,
        backgroundFence()
      )
      deleted += count
      if (count < CLEANUP_BATCH_SIZE) break
    }
    if (deleted > 0) console.log(`[activity] Removed ${deleted} expired entries`)
  } catch (error) {
    logActivityError('Cleanup failed', error)
  } finally {
    running = false
  }
  return deleted
}
