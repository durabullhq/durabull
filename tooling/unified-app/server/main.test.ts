import { expect, test } from 'bun:test'

test('the demo is not part of the production executable', async () => {
  const server = await Bun.build({
    entrypoints: [new URL('main.ts', import.meta.url).pathname],
    target: 'bun',
    packages: 'external',
    metafile: true,
  })
  const files = Object.keys(server.metafile?.inputs ?? {})
  expect(files.length).toBeGreaterThan(100)
  expect(files.filter((file) => /demo|workload|scripts\/seed/.test(file))).toEqual([])
})
