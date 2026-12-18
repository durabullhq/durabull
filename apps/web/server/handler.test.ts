import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUnifiedHandler } from './handler'

let directory: string
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'durabull-routing-'))
  await mkdir(join(directory, 'assets'))
  await writeFile(join(directory, 'assets/test.js'), 'window.test = true')
  await writeFile(join(directory, 'favicon.svg'), '<svg/>')
  await writeFile(join(directory, '.secret'), 'must not be served')
})
afterAll(() => rm(directory, { recursive: true, force: true }))

test('marketing URLs retain redirects, search, catalog and host-specific MCP behavior', async () => {
  const marketing = join(directory, 'marketing')
  await mkdir(join(marketing, 'api'), { recursive: true })
  await mkdir(join(marketing, 'ui'), { recursive: true })
  await writeFile(join(marketing, 'api/search'), '{"search":"index"}')
  await writeFile(join(marketing, 'ui/index.html'), '<html>catalog</html>')
  const handler = createUnifiedHandler({
    clientDirectory: directory,
    marketingDirectory: marketing,
    api: () => new Response('MCP protocol'),
    pages: () => new Response('Public page'),
  })
  const get = (path: string, host = 'durabull.io') => handler(new Request(`https://${host}${path}`))
  const redirect = await get('/mcp?source=nav')
  expect(redirect.status).toBe(308)
  expect(redirect.headers.get('Location')).toBe('/mcp/?source=nav')
  expect(await (await get('/mcp/')).text()).toBe('Public page')
  expect(await (await get('/mcp/', 'app.durabull.io')).text()).toBe('MCP protocol')
  const search = await get('/api/search')
  expect(search.headers.get('Content-Type')).toBe('application/json')
  expect(await search.json()).toEqual({ search: 'index' })
  expect(await (await get('/ui/')).text()).toBe('<html>catalog</html>')
  expect(await (await get('/assets/test.js')).text()).toBe('window.test = true')
  expect((await get('/~marketing/')).status).toBe(404)
})

test('protocol requests retain identity, raw body, query, status and multiple cookies', async () => {
  for (const path of [
    '/api/billing/webhook',
    '/mcp',
    '/mcp/',
    '/.well-known/oauth-protected-resource',
    '/ingest/batch',
  ]) {
    const request = new Request(`https://app.durabull.io${path}?raw=%2F`, {
      method: 'POST',
      headers: { authorization: 'Bearer test', cookie: 'session=test' },
      body: '{ "preserve": "byte spacing" }',
    })
    const response = new Response('protocol stream', { status: 202 })
    response.headers.append('Set-Cookie', 'first=1; HttpOnly')
    response.headers.append('Set-Cookie', 'second=2; HttpOnly')
    const handler = createUnifiedHandler({
      clientDirectory: directory,
      api: async (received) => {
        expect(received).toBe(request)
        expect(await received.text()).toBe('{ "preserve": "byte spacing" }')
        return response
      },
      pages: () => {
        throw new Error('Protocol reached page renderer')
      },
    })
    expect(await handler(request)).toBe(response)
    expect(response.headers.getSetCookie()).toHaveLength(2)
    expect(response.headers.has('Cache-Control')).toBe(false)
  }
})

test('page documents are private, preserve redirects, and do not overmatch API names', async () => {
  const handler = createUnifiedHandler({
    clientDirectory: directory,
    api: () => {
      throw new Error('Page reached backend')
    },
    pages: () =>
      new Response(null, { status: 307, headers: { Location: '/login?redirect=%2Fapiary' } }),
  })
  const response = await handler(new Request('https://app.durabull.io/apiary'))
  expect(response.status).toBe(307)
  expect(response.headers.get('Location')).toBe('/login?redirect=%2Fapiary')
  expect(response.headers.get('Cache-Control')).toBe('private, no-store')
})

test('hashed assets, HEAD, missing files and traversal stay separate from page fallback', async () => {
  const handler = createUnifiedHandler({
    clientDirectory: directory,
    api: () => {
      throw new Error('Unexpected backend')
    },
    pages: () => new Response('page'),
  })
  const asset = await handler(new Request('http://localhost/assets/test.js'))
  expect(await asset.text()).toBe('window.test = true')
  expect(asset.headers.get('Cache-Control')).toContain('immutable')
  const head = await handler(new Request('http://localhost/favicon.svg', { method: 'HEAD' }))
  expect(head.headers.get('Content-Type')).toContain('image/svg+xml')
  expect(await head.text()).toBe('')
  for (const path of ['/assets/missing.js', '/%2esecret', '/%2e%2e%2fpackage.json']) {
    expect((await handler(new Request(`http://localhost${path}`))).status).toBe(404)
  }
  expect((await handler(new Request('http://localhost/%ZZ'))).status).toBe(400)
})

test('marketing blocks open redirects, redirects www to apex in one hop, and marks non-canonical hosts noindex', async () => {
  const marketing = join(directory, 'marketing-security')
  await mkdir(marketing, { recursive: true })
  await writeFile(join(marketing, 'video.mp4'), '0123456789abcdef')

  const previousHosts = process.env.DURABULL_MARKETING_HOSTS
  process.env.DURABULL_MARKETING_HOSTS = 'durabull.io,www.durabull.io,beta.durabull.io'
  try {
    const handler = createUnifiedHandler({
      clientDirectory: directory,
      marketingDirectory: marketing,
      api: () => new Response('backend'),
      pages: () => Response.redirect('https://durabull.io/pricing/', 302),
    })

    for (const evilPath of [
      '//evil',
      '//example.invalid/landing?x=1',
      '//3232235777',
      '/\\evil',
      '/%2f%2fevil',
      '/%5cevil',
    ]) {
      const response = await handler(new Request(`https://durabull.io${evilPath}`))
      expect(response.status).toBe(404)
      expect(response.headers.get('Location')).toBeNull()
    }

    const wwwRoot = await handler(new Request('https://www.durabull.io/pricing?ref=nav'))
    expect(wwwRoot.status).toBe(301)
    expect(wwwRoot.headers.get('Location')).toBe('https://durabull.io/pricing/?ref=nav')

    // Immutable Response.redirect from pages() must not throw when headers are set.
    const betaPage = await handler(new Request('https://beta.durabull.io/about/'))
    expect(betaPage.status).toBe(302)
    expect(betaPage.headers.get('Cache-Control')).toBe('private, no-store')
    expect(betaPage.headers.get('X-Robots-Tag')).toBe('noindex, nofollow')

    const canonicalPage = await handler(new Request('https://durabull.io/about/'))
    expect(canonicalPage.headers.get('X-Robots-Tag')).toBeNull()
  } finally {
    if (previousHosts === undefined) delete process.env.DURABULL_MARKETING_HOSTS
    else process.env.DURABULL_MARKETING_HOSTS = previousHosts
  }
})

test('static files support ETag/304 and HTTP Range/206/416', async () => {
  const marketing = join(directory, 'marketing-range')
  await mkdir(marketing, { recursive: true })
  await writeFile(join(marketing, 'sample.mp4'), '0123456789abcdef')

  const handler = createUnifiedHandler({
    clientDirectory: directory,
    marketingDirectory: marketing,
    api: () => new Response('backend'),
    pages: () => new Response('page'),
  })

  const full = await handler(new Request('https://durabull.io/sample.mp4'))
  expect(full.status).toBe(200)
  expect(full.headers.get('Accept-Ranges')).toBe('bytes')
  const etag = full.headers.get('ETag')
  expect(etag).toMatch(/^W\/"16-\d+"$/)

  const notModified = await handler(
    new Request('https://durabull.io/sample.mp4', { headers: { 'If-None-Match': etag! } })
  )
  expect(notModified.status).toBe(304)
  expect(notModified.headers.get('ETag')).toBe(etag)

  const partial = await handler(
    new Request('https://durabull.io/sample.mp4', { headers: { Range: 'bytes=2-5' } })
  )
  expect(partial.status).toBe(206)
  expect(partial.headers.get('Content-Range')).toBe('bytes 2-5/16')
  expect(await partial.text()).toBe('2345')

  const suffix = await handler(
    new Request('https://durabull.io/sample.mp4', { headers: { Range: 'bytes=-4' } })
  )
  expect(suffix.status).toBe(206)
  expect(suffix.headers.get('Content-Range')).toBe('bytes 12-15/16')
  expect(await suffix.text()).toBe('cdef')

  const headPartial = await handler(
    new Request('https://durabull.io/sample.mp4', {
      method: 'HEAD',
      headers: { Range: 'bytes=0-3' },
    })
  )
  expect(headPartial.status).toBe(206)
  expect(await headPartial.text()).toBe('')

  const unsatisfiable = await handler(
    new Request('https://durabull.io/sample.mp4', { headers: { Range: 'bytes=99-120' } })
  )
  expect(unsatisfiable.status).toBe(416)
  expect(unsatisfiable.headers.get('Content-Range')).toBe('bytes */16')
})
