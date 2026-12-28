import { expect, test } from 'bun:test'

async function inputs(entry: string, external: string[] = []): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [new URL(entry, import.meta.url).pathname],
    target: 'bun',
    external,
    ...(external.length === 0 ? { packages: 'external' as const } : {}),
    metafile: true,
  })
  return Object.keys(result.metafile?.inputs ?? {})
}

test('scripts that seed or wipe a Redis are not part of the production executable', async () => {
  const server = await inputs('main.ts')
  expect(server.length).toBeGreaterThan(100)
  expect(server.filter((file) => /tooling\/scripts|scripts\/seed/.test(file))).toEqual([])

  // The generator behind the demo accounts, without its command line, which starts with a wipe.
  const generator = await inputs(
    '../../../packages/fleet-demo-workload/src/demo-fleet.ts',
    ['bullmq', 'ioredis']
  )
  expect(generator.some((file) => file.endsWith('src/connection-runtime.ts'))).toBe(true)
  expect(generator.filter((file) => file.endsWith('src/index.ts'))).toEqual([])
})
