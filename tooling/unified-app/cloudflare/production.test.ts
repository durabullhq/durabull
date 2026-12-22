import { expect, test } from 'bun:test'
import config from '../wrangler.jsonc'
import { containerInstance, isContainerFenced } from './env-allowlist'

const { routes, vars } = config.env.production
const settings: Record<string, string | undefined> = vars
const appIsRouted = routes.some(({ pattern }) => pattern.startsWith('app.'))
const isOn = (name: string) => settings[name] === 'true'

test('the app only gets a route when its container may start', () => {
  expect(appIsRouted).toBe(!isContainerFenced(settings))
})

test('background jobs and the demo stay off until the app has moved here', () => {
  expect(['true', 'false']).toContain(settings.DURABULL_BACKGROUND_ENABLED ?? '')
  expect(['true', 'false']).toContain(settings.DURABULL_DEMO_ENABLED ?? '')
  if (!appIsRouted) expect(isOn('DURABULL_BACKGROUND_ENABLED')).toBe(false)
  // The demo's Redis lives in the container, which only stays awake for the jobs.
  if (!isOn('DURABULL_BACKGROUND_ENABLED')) expect(isOn('DURABULL_DEMO_ENABLED')).toBe(false)
})

test('the container has the memory that was chosen for it', () => {
  expect(containerInstance(settings).memoryMib).toBe(
    Number(settings.DURABULL_CONTAINER_MEMORY_MIB)
  )
})
