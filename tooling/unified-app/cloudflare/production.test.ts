import { expect, test } from 'bun:test'
import config from '../wrangler.jsonc'
import { CONTAINER_ENV_KEYS, containerInstance, isContainerFenced } from './env-allowlist'

const { production } = config.env
const settings: Record<string, string | undefined> = production.vars
const inherited: string[] = production.secrets.required
const readByTheContainer = new Set<string>(CONTAINER_ENV_KEYS)

test('the three hostnames belong to this Worker', () => {
  expect(production.routes).toEqual(
    ['durabull.io', 'www.durabull.io', 'app.durabull.io'].map((pattern) => ({
      pattern,
      custom_domain: true,
    }))
  )
})

test('the app may start and owns the background jobs', () => {
  expect(isContainerFenced(settings)).toBe(false)
  expect(settings.DURABULL_BACKGROUND_ENABLED).toBe('true')
})

// State that production already has: which slot serves and owns the jobs is stored under these names.
test('releases keep using the objects that exist', async () => {
  expect(production.name).toBe('durabull-production')
  expect(production.durable_objects.bindings).toEqual([
    { name: 'DURABULL_APP', class_name: 'DurabullContainer' },
    { name: 'DURABULL_ROLLOUT', class_name: 'DurabullRollout' },
    { name: 'DURABULL_SIGNPOST', class_name: 'DurabullSignpost' },
  ])
  expect(config.migrations.map(({ tag }) => tag)).toEqual(['v1', 'v2', 'v3'])
  const worker = await Bun.file(new URL('worker.ts', import.meta.url)).text()
  expect(worker).toContain("DURABULL_ROLLOUT.getByName('main'")
  expect(worker).toContain('`slot-${index + 1}`')
  expect(worker).not.toMatch(/\.jurisdiction\(/)
})

test('settings that stay in the dashboard are ones the application reads', () => {
  expect(inherited.filter((name) => !readByTheContainer.has(name))).toEqual([])
  expect(inherited.filter((name) => name in settings)).toEqual([])
})

test('the demo is not part of production', async () => {
  const names = [...readByTheContainer, ...Object.keys(settings), ...inherited]
  expect(names.filter((name) => /DEMO|WORKLOAD/.test(name))).toEqual([])
  const server = await Bun.build({
    entrypoints: [new URL('../server/main.ts', import.meta.url).pathname],
    target: 'bun',
    packages: 'external',
    metafile: true,
  })
  const files = Object.keys(server.metafile?.inputs ?? {})
  expect(files.length).toBeGreaterThan(100)
  expect(files.filter((file) => /demo|workload|scripts\/seed/.test(file))).toEqual([])
})

test('the container has the memory that was chosen for it', () => {
  expect(containerInstance(settings).memoryMib).toBe(Number(settings.DURABULL_CONTAINER_MEMORY_MIB))
})
