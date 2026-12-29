import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { docsDirectory, docsFrom } from './docs-directory'

let root: string
const own = () => join(root, 'own')
const released = () => join(root, 'released')

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'durabull-docs-'))
  for (const [name, text] of [
    ['own/guide/setup.mdx', 'new'],
    ['own/unreleased.mdx', 'new'],
    ['released/guide/setup.mdx', 'released'],
  ] as const) {
    await mkdir(join(root, name, '..'), { recursive: true })
    await writeFile(join(root, name), text)
  }
})
afterAll(() => rm(root, { recursive: true, force: true }))

const load = (directory: string, id: string) =>
  (docsFrom(directory, own()).load as (id: string) => Promise<string | null>)(id)

test('uses the documentation of this branch unless told otherwise', async () => {
  expect(docsDirectory('')).toEndWith('/apps/web/content/documentation')
  expect(docsDirectory(' /released/docs/ ')).toBe('/released/docs')
  expect(() => docsDirectory('released/docs')).toThrow('absolute')
  expect(await load(own(), join(own(), 'guide/setup.mdx'))).toBeNull()
})

test('replaces the text of documentation pages and of nothing else', async () => {
  const page = join(own(), 'guide/setup.mdx')
  expect(await load(released(), `${page}?collection=docs`)).toBe('released')
  expect(await load(released(), join(root, 'elsewhere/setup.mdx'))).toBeNull()
  expect(await load(released(), `${own()}-other/setup.mdx`)).toBeNull()
})

test('a page that was never released stops the build', async () => {
  expect(load(released(), join(own(), 'unreleased.mdx'))).rejects.toThrow('ENOENT')
})
