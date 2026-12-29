import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DEMO_PATH } from '../src/lib/demo'
import { bunFiles } from './bun-files'
import { createSiteHandler, isBackendPath } from './site'

const FILES: Record<string, string> = {
  'assets/app-abc.js': 'window.app = true',
  'site/index.html': '<html>home</html>',
  'site/404.html': '<html>missing</html>',
  'site/pricing/index.html': '<html>pricing</html>',
  'site/mcp/index.html': '<html>mcp page</html>',
  'site/documentation/v1.2/index.html': '<html>versioned</html>',
  'site/ui/index.html': '<html>catalog</html>',
  'site/api/search': '{"search":"index"}',
  'site/llms.txt': 'llms',
  'site/videos/demo.mp4': '0123456789',
  'site/with space.txt': 'spaced',
  'site/.secret': 'never',
  'app/index.html': '<html>dashboard</html>',
  'app/favicon.svg': '<svg/>',
}

let directory: string
let handler: (request: Request) => Promise<Response>
let forwarded: Request[]

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-site-'))
  for (const [name, content] of Object.entries(FILES)) {
    await mkdir(dirname(join(directory, name)), { recursive: true })
    await writeFile(join(directory, name), content)
  }
  forwarded = []
  handler = createSiteHandler({
    files: bunFiles(directory),
    backend: (request) => {
      forwarded.push(request)
      return new Response('backend', { status: 202 })
    },
    surfaceOf: ({ hostname }) => (/^(app|dash)/.test(hostname) ? 'app' : 'site'),
  })
})
afterAll(() => rm(directory, { recursive: true, force: true }))

const get = (url: string, init?: RequestInit) => handler(new Request(url, init))

describe('public site', () => {
  test('serves pages with and without a trailing slash, without redirecting', async () => {
    for (const path of ['/', '/pricing/', '/pricing', '/pricing/index.html', '/pricing?ref=x']) {
      const response = await get(`https://durabull.io${path}`)
      expect(response.status, path).toBe(200)
      expect(response.headers.get('Content-Type')).toContain('text/html')
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate')
      expect(response.headers.has('X-Robots-Tag')).toBe(false)
    }
    expect(await (await get('https://durabull.io/documentation/v1.2')).text()).toContain(
      'versioned'
    )
  })

  test('keeps /mcp and the search index on the site although the names match backend paths', async () => {
    expect(await (await get('https://durabull.io/mcp')).text()).toContain('mcp page')
    const search = await get('https://durabull.io/api/search')
    expect(search.headers.get('Content-Type')).toBe('application/json')
    expect(await search.json()).toEqual({ search: 'index' })
    expect((await get('https://durabull.io/api/health')).status).toBe(404)
  })

  test('tells the pages which analytics the server is configured for, at run time', async () => {
    const names = ['POSTHOG_KEY', 'GA_MEASUREMENT_ID', 'DURABULL_DEMO_HOST'] as const
    const previous = names.map((name) => process.env[name])
    const config = async () => {
      const response = await get('https://durabull.io/api/site-config')
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      return response.json()
    }
    try {
      for (const name of names) delete process.env[name]
      expect(await config()).toEqual({
        posthogKey: null,
        gaMeasurementId: null,
        liveDemoUrl: null,
      })
      process.env.POSTHOG_KEY = ' phc_example '
      process.env.GA_MEASUREMENT_ID = 'G-EXAMPLE'
      process.env.DURABULL_DEMO_HOST = 'Demo.example.com'
      expect(await config()).toEqual({
        posthogKey: 'phc_example',
        gaMeasurementId: 'G-EXAMPLE',
        liveDemoUrl: 'https://demo.example.com',
      })
      process.env.DURABULL_DEMO_HOST = 'demo.localhost:3000'
      expect((await config()).liveDemoUrl).toBe('http://demo.localhost:3000')
    } finally {
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name]
        else process.env[name] = previous[index]
      })
    }
  })

  test('moves /ui and the retired /v2/ preview to addresses that work', async () => {
    const location = async (path: string) => {
      const response = await get(`https://durabull.io${path}`)
      return [response.status, response.headers.get('Location')]
    }
    expect(await location('/ui?path=/story/x')).toEqual([308, '/ui/?path=/story/x'])
    expect(await location('/v2/')).toEqual([308, '/'])
    expect(await (await get('https://durabull.io/ui/')).text()).toContain('catalog')
  })

  test('answers unknown pages with the 404 page, also for conditional requests', async () => {
    for (const headers of [new Headers(), new Headers({ 'If-None-Match': '*' })]) {
      const response = await get('https://durabull.io/nope/', { headers })
      expect(response.status).toBe(404)
      expect(await response.text()).toContain('missing')
    }
  })

  test('redirects www to the apex and nowhere else', async () => {
    const location = async (path: string) => {
      const response = await get(`https://www.durabull.io${path}`)
      expect(response.status).toBe(301)
      return response.headers.get('Location')
    }
    expect(await location('/pricing?a=1')).toBe('https://durabull.io/pricing?a=1')
    expect(await location('//evil.example/x')).toBe('https://durabull.io/evil.example/x')
  })

  test('is not indexed on other hostnames', async () => {
    const response = await get('https://beta.durabull.io/')
    expect(response.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')
  })
})

describe('dashboard', () => {
  test('hands every client-side route to the application with the API security policy', async () => {
    for (const path of ['/', '/login', '/acme/c/1/queues/a.b/jobs/1', '/setup/']) {
      const response = await get(`https://app.durabull.io${path}`)
      expect(response.status, path).toBe(200)
      expect(await response.text()).toContain('dashboard')
      expect(response.headers.get('Cache-Control')).toContain('no-store')
      expect(response.headers.get('X-Frame-Options')).toBe('DENY')
      expect(response.headers.get('Strict-Transport-Security')).toContain('max-age=31536000')
    }
  })

  test('does not leak files of the public site', async () => {
    expect(await (await get('https://app.durabull.io/llms.txt')).text()).toContain('dashboard')
  })
})

describe('backend', () => {
  test('matches whole path segments only', () => {
    expect(isBackendPath('/api')).toBe(true)
    expect(isBackendPath('/.well-known/openid-configuration')).toBe(true)
    expect(isBackendPath('/apikeys')).toBe(false)
    expect(isBackendPath('/mcp-guide')).toBe(false)
  })

  test('receives the original request and answers unchanged', async () => {
    for (const path of ['/api/billing/webhook', '/mcp', '/mcp/', '/ingest/batch']) {
      const request = new Request(`https://app.durabull.io${path}?raw=%2F`, {
        method: 'POST',
        body: '{ "preserve": "byte spacing" }',
      })
      const response = await handler(request)
      expect(response.status).toBe(202)
      expect(response.headers.has('Cache-Control')).toBe(false)
      expect(forwarded.at(-1)).toBe(request)
    }
  })
})

describe('the demo', () => {
  test('uses the address the dashboard uses, which search engines should not list', async () => {
    for (const path of [DEMO_PATH, `${DEMO_PATH}/acme/alerts`, `${DEMO_PATH}?org=acme`]) {
      const response = await get(`https://app.durabull.io${path}`)
      expect(await response.text(), path).toContain('dashboard')
      expect(response.headers.get('X-Robots-Tag'), path).toBe('noindex, nofollow')
    }
    for (const path of ['/demo', '/~demos', '/acme/~demo']) {
      const response = await get(`https://app.durabull.io${path}`)
      expect(response.headers.has('X-Robots-Tag'), path).toBe(false)
    }
    expect((await get(`https://durabull.io${DEMO_PATH}`)).status).toBe(404)
  })
})

describe('files', () => {
  test('hashed bundles are shared by both surfaces and never fall back to a page', async () => {
    for (const host of ['durabull.io', 'app.durabull.io']) {
      const asset = await get(`https://${host}/assets/app-abc.js`)
      expect(await asset.text()).toBe('window.app = true')
      expect(asset.headers.get('Cache-Control')).toContain('immutable')
      const missing = await get(`https://${host}/assets/old-def.js`)
      expect(missing.status).toBe(404)
      expect(missing.headers.has('Cache-Control')).toBe(false)
    }
  })

  test('refuses hidden files, traversal and malformed paths', async () => {
    for (const path of ['/.secret', '/%2e%2e/app/index.html', '/a%5C..%5Cb', '//evil.example']) {
      const response = await get(`https://durabull.io${path}`)
      expect(response.status, path).toBe(404)
      expect(response.headers.has('Location')).toBe(false)
    }
    expect((await get('https://durabull.io/%E0%A4%A')).status).toBe(400)
    expect(await (await get('https://durabull.io/with%20space.txt')).text()).toBe('spaced')
  })

  test('supports HEAD, revalidation and rejects writes', async () => {
    const url = 'https://durabull.io/llms.txt'
    const head = await get(url, { method: 'HEAD' })
    expect([head.status, await head.text()]).toEqual([200, ''])
    const etag = head.headers.get('ETag') as string
    const cached = await get(url, { headers: { 'If-None-Match': etag } })
    expect([cached.status, await cached.text()]).toEqual([304, ''])
    const write = await get(url, { method: 'POST' })
    expect([write.status, write.headers.get('Allow')]).toEqual([405, 'GET, HEAD'])
  })

  test('supports byte ranges for video playback', async () => {
    const url = 'https://durabull.io/videos/demo.mp4'
    const range = async (value: string, extra = {}) => {
      const response = await get(url, { headers: { Range: value, ...extra } })
      return [response.status, response.headers.get('Content-Range'), await response.text()]
    }
    expect(await range('bytes=0-1')).toEqual([206, 'bytes 0-1/10', '01'])
    expect(await range('bytes=7-')).toEqual([206, 'bytes 7-9/10', '789'])
    expect(await range('bytes=-3')).toEqual([206, 'bytes 7-9/10', '789'])
    expect(await range('bytes=8-99')).toEqual([206, 'bytes 8-9/10', '89'])
    expect(await range('bytes=10-')).toEqual([416, 'bytes */10', ''])
    // Unsupported or outdated range requests get the whole file.
    expect(await range('bytes=0-1,4-5')).toEqual([200, null, '0123456789'])
    expect(await range('bytes=0-1', { 'If-Range': '"old"' })).toEqual([200, null, '0123456789'])
    expect((await get(url)).headers.get('Accept-Ranges')).toBe('bytes')
  })
})
