import { expect, test } from 'bun:test'
import { drainBackgroundTasks, trackBackgroundTask } from './background-tasks'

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
