import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'

const script = `console.log(${JSON.stringify('durabull '.repeat(400))})`
const FILES: Record<string, string> = {
  'assets/app-abc.js': script,
  'assets/tiny.js': 'x',
  'site/index.html': '<html>home</html>',
  'site/404.html': '<html>missing</html>',
  'site/api/search': JSON.stringify({ index: 'words '.repeat(400) }),
  'app/index.html': '<html>dashboard</html>',
}

let directory: string
let handle: (request: Request) => Response | Promise<Response>
const previousHosts = process.env.DURABULL_MARKETING_HOSTS

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-whole-'))
  for (const [name, content] of Object.entries(FILES)) {
    await mkdir(dirname(join(directory, name)), { recursive: true })
    await writeFile(join(directory, name), content)
  }
  const compress = Bun.spawnSync(['bun', join(import.meta.dir, '../scripts/compress.ts'), directory])
  expect(compress.exitCode).toBe(0)
  process.env.DURABULL_MARKETING_HOSTS = 'durabull.io,www.durabull.io'
  const { createWholeProduct } = await import('./whole-product')
  handle = createWholeProduct(directory, ({ url }) => new Response(`backend ${new URL(url).pathname}`))
})
afterAll(async () => {
  if (previousHosts === undefined) delete process.env.DURABULL_MARKETING_HOSTS
  else process.env.DURABULL_MARKETING_HOSTS = previousHosts
  await rm(directory, { recursive: true, force: true })
})

// Behind Render every request arrives as plain http.
const get = (url: string, headers: Record<string, string> = {}) =>
  handle(new Request(url, { headers }))
const text = async (url: string) => (await get(url)).text()

describe('one container behind a platform that ends TLS', () => {
  test('serves site, dashboard and API by hostname and never redirects to itself', async () => {
    expect(await text('http://durabull.io/')).toContain('home')
    expect(await text('http://app.durabull.io/')).toContain('dashboard')
    expect(await text('http://app.durabull.io/api/session')).toBe('backend /api/session')
    expect(await text('http://app.durabull.io/mcp')).toBe('backend /mcp')
    const www = await get('http://www.durabull.io/pricing?x=1')
    expect(www.headers.get('Location')).toBe('https://durabull.io/pricing?x=1')
  })

  test('is healthy under every hostname the platform may ask with', async () => {
    for (const host of ['durabull.io', 'www.durabull.io', 'app.durabull.io', 'x.onrender.com']) {
      expect(await text(`http://${host}/api/health`), host).toBe('backend /api/health')
    }
  })

  test('has no public way to take over the background jobs', async () => {
    const paths = ['/__container/activate', '/__container/ready', '/__rollout/x']
    for (const path of paths) {
      const response = await handle(new Request(`http://app.durabull.io${path}`, { method: 'POST' }))
      expect(response.status, path).toBe(405)
    }
  })

  test('shows both surfaces on the address of a service without a domain', async () => {
    const home = 'http://durabull-latest.onrender.com/'
    expect(await text(home)).toContain('dashboard')
    const switched = await get(`${home}?surface=site`)
    expect(switched.status).toBe(302)
    const cookie = switched.headers.get('Set-Cookie')?.split(';')[0] ?? ''
    const site = await get(home, { Cookie: cookie })
    expect(await site.text()).toContain('home')
    expect(site.headers.get('X-Robots-Tag')).toContain('noindex')
  })
})

describe('compressed copies', () => {
  const asset = 'http://durabull.io/assets/app-abc.js'

  test('go to everyone who accepts them, unchanged after decompression', async () => {
    for (const accept of ['br', 'gzip, deflate, br, zstd', 'gzip, br;q=0.5']) {
      const response = await get(asset, { 'Accept-Encoding': accept })
      const body = await response.bytes()
      expect(response.headers.get('Content-Encoding'), accept).toBe('br')
      expect(response.headers.get('Content-Length')).toBe(String(body.byteLength))
      expect(response.headers.get('Content-Type')).toContain('javascript')
      expect(response.headers.get('Vary')).toBe('Accept-Encoding')
      expect(response.headers.get('Cache-Control')).toContain('immutable')
      expect(body.byteLength).toBeLessThan(script.length / 5)
      expect(brotliDecompressSync(body).toString()).toBe(script)
    }
  })

  test('go to nobody else', async () => {
    for (const accept of ['', 'gzip', 'br;q=0', 'gzip, br;q=0.0, deflate', 'brotli']) {
      const response = await get(asset, { 'Accept-Encoding': accept })
      expect(response.headers.has('Content-Encoding'), accept).toBe(false)
      expect(response.headers.get('Vary')).toBe('Accept-Encoding')
      expect(await response.text()).toBe(script)
    }
  })

  test('never mix with ranges or with the validator of the original', async () => {
    const range = await get(asset, { 'Accept-Encoding': 'br', Range: 'bytes=0-6' })
    // Bundles are always sent whole; what matters is that the bytes are the original's.
    expect(range.headers.has('Content-Encoding')).toBe(false)
    const plain = (await get(asset)).headers.get('ETag') ?? ''
    const packed = (await get(asset, { 'Accept-Encoding': 'br' })).headers.get('ETag') ?? ''
    expect(packed).not.toBe(plain)
    const revalidated = await get(asset, { 'Accept-Encoding': 'br', 'If-None-Match': packed })
    expect(revalidated.status).toBe(304)
    expect(revalidated.headers.get('Vary')).toBe('Accept-Encoding')
  })

  test('exist for the search index, and not for what does not shrink', async () => {
    const accept = { 'Accept-Encoding': 'br' }
    const search = await get('http://durabull.io/api/search', accept)
    expect(search.headers.get('Content-Encoding')).toBe('br')
    expect(search.headers.get('Content-Type')).toBe('application/json')
    const tiny = await get('http://durabull.io/assets/tiny.js', accept)
    expect(tiny.headers.has('Content-Encoding')).toBe(false)
  })
})
