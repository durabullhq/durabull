import { expect, test } from 'bun:test'
import {
  drainBackgroundTasks,
  runGracefulShutdown,
  startBackgroundOwnership,
  trackBackgroundTask,
} from './background-tasks'

test('drain waits for in-flight and nested work before allowing database shutdown', async () => {
  let release!: () => void
  let finished = false
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  void trackBackgroundTask(async () => {
    await gate
    await trackBackgroundTask(async () => {
      await Bun.sleep(5)
      finished = true
    })
  })
  let drained = false
  const drain = drainBackgroundTasks(1000).then(() => {
    drained = true
  })
  await Bun.sleep(5)
  expect(drained).toBe(false)
  release()
  await drain
  expect(finished).toBe(true)
})

test('a stuck task prevents premature pool closure and can be drained after recovery', async () => {
  let release!: () => void
  const task = trackBackgroundTask(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
  )
  await expect(drainBackgroundTasks(5)).rejects.toThrow('Timed out')
  release()
  await task
  await drainBackgroundTasks()
})

test('standby mode skips syncStoredEnforcement and all background timers', async () => {
  const calls: string[] = []
  const result = await startBackgroundOwnership(false, {
    syncStoredEnforcement: async () => {
      calls.push('syncStoredEnforcement')
      return 3
    },
    startAlertMonitor: () => calls.push('alertMonitor'),
    startRedisHealthCleanupJob: () => calls.push('redisHealthCleanup'),
    startActivityCleanupJob: () => calls.push('activityCleanup'),
    startBillingLifecycle: () => calls.push('billingLifecycle'),
    startTelemetryHeartbeat: () => calls.push('telemetryHeartbeat'),
    startWeeklyEmail: () => calls.push('weeklyEmail'),
    log: () => {},
  })

  expect(result).toEqual({ started: false, relaxedEnforcement: 0 })
  expect(calls).toEqual([])
})

test('active background mode runs syncStoredEnforcement before starting timers', async () => {
  const calls: string[] = []
  const result = await startBackgroundOwnership(true, {
    syncStoredEnforcement: async () => {
      calls.push('syncStoredEnforcement')
      return 1
    },
    startAlertMonitor: () => calls.push('alertMonitor'),
    startRedisHealthCleanupJob: () => calls.push('redisHealthCleanup'),
    startActivityCleanupJob: () => calls.push('activityCleanup'),
    startBillingLifecycle: () => calls.push('billingLifecycle'),
    startTelemetryHeartbeat: () => calls.push('telemetryHeartbeat'),
    startWeeklyEmail: () => calls.push('weeklyEmail'),
    log: () => {},
  })

  expect(result).toEqual({ started: true, relaxedEnforcement: 1 })
  expect(calls).toEqual([
    'syncStoredEnforcement',
    'alertMonitor',
    'redisHealthCleanup',
    'activityCleanup',
    'billingLifecycle',
    'telemetryHeartbeat',
    'weeklyEmail',
  ])
})

test('graceful shutdown still closes the database when a background task never settles', async () => {
  let release!: () => void
  const hungTask = trackBackgroundTask(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
  )
  let dbClosed = false
  let loopsStopped = false

  const { clean } = await runGracefulShutdown({
    stopLoops: () => {
      loopsStopped = true
    },
    drain: drainBackgroundTasks,
    shutdownAnalytics: () => new Promise<void>(() => {}),
    closeDb: async () => {
      dbClosed = true
    },
    drainTimeoutMs: 15,
    analyticsTimeoutMs: 15,
    log: () => {},
    warn: () => {},
  })

  expect(loopsStopped).toBe(true)
  expect(clean).toBe(false)
  expect(dbClosed).toBe(true)

  release()
  await hungTask
  await drainBackgroundTasks()
})

test('a shutdown says how much could not be written', async () => {
  const warnings: string[] = []
  await runGracefulShutdown({
    stopLoops: () => {},
    drain: async () => {
      throw new Error('Timed out')
    },
    unwritten: () => ({ 'activity entries': 7, 'MCP audit events': 0 }),
    shutdownAnalytics: async () => {},
    closeDb: async () => {},
    log: () => {},
    warn: (message) => warnings.push(message),
  })
  expect(warnings.filter((line) => line.includes('Lost'))).toEqual([
    '[shutdown] Lost 7 activity entries that could not be written in time.',
  ])
})
