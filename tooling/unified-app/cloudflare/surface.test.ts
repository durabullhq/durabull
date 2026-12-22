import { expect, test } from 'bun:test'
import config from '../wrangler.jsonc'
import { createSurfaceSelector, surfaceSwitch } from './surface'

const select = createSurfaceSelector('durabull.io, www.durabull.io')
const surface = (url: string, cookie = '') =>
  select(new URL(url), new Request(url, { headers: { Cookie: cookie } }))

test('production goes by hostname and ignores the cookie', () => {
  expect(surface('https://durabull.io/')).toBe('site')
  expect(surface('https://www.durabull.io/')).toBe('site')
  expect(surface('https://app.durabull.io/', 'durabull_surface=site')).toBe('app')
  expect(surfaceSwitch(new URL('https://app.durabull.io/?surface=site'))).toBeNull()
  expect(surfaceSwitch(new URL('https://durabull.io/?surface=app'))).toBeNull()
})

test('a single workers.dev address can show either surface', () => {
  const origin = 'https://durabull-unified.someone.workers.dev'
  expect(surface(origin)).toBe('app')
  expect(surface(origin, 'a=1; durabull_surface=site')).toBe('site')
  expect(surface(origin, 'not_durabull_surface=site')).toBe('app')

  const response = surfaceSwitch(new URL(`${origin}/pricing?surface=site&ref=1`))
  expect(response?.status).toBe(302)
  expect(response?.headers.get('Location')).toBe('/pricing?ref=1')
  expect(response?.headers.get('Set-Cookie')).toStartWith('durabull_surface=site;')
  expect(
    surfaceSwitch(new URL(`${origin}//evil.example?surface=app`))?.headers.get('Location')
  ).toBe('/evil.example')
  expect(surfaceSwitch(new URL(`${origin}/?surface=other`))).toBeNull()
})

test('missing bundles reach the Worker, and the folders behind it are not public', () => {
  // The asset store answers excluded addresses itself, with the headers of files that exist.
  expect(config.assets.run_worker_first.filter((rule) => rule.startsWith('!'))).toEqual([])
  expect(config.assets.run_worker_first).toEqual(expect.arrayContaining(['/site/*', '/app/*']))
  expect(config.assets.not_found_handling).toBe('none')
})
