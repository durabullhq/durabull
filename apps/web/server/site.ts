/**
 * How public requests map to static files and to the backend.
 *
 * This module only uses web standards, so the exact same code decides in the
 * Cloudflare Worker, in the container that serves everything by itself on Render,
 * and in `server.ts` (local runs and tests).
 *
 * Files live under three prefixes:
 *   /assets/**  content-hashed bundles of both surfaces, shared
 *   /site/**    marketing pages and documentation, rendered at build time
 *   /app/**     the dashboard's single page application
 */
export type Surface = 'site' | 'app'

export interface StaticFiles {
  /**
   * Respond with the file stored under `key` (a decoded absolute path), honoring
   * `If-None-Match`, or resolve to null when there is no such file.
   */
  get(key: string, request: Request): Promise<Response | null>
}

export interface SiteOptions {
  files: StaticFiles
  backend: (request: Request) => Response | Promise<Response>
  surfaceOf: (url: URL, request: Request) => Surface
  /**
   * The platform in front ends TLS and sends plain http to https itself, so every request
   * arrives here as http. Redirecting those would never end.
   */
  tlsEndsBefore?: boolean
}

const APEX_HOST = 'durabull.io'
const CANONICAL_HOSTS = new Set([APEX_HOST, 'app.durabull.io'])
const PUBLIC_HOSTS = new Set([...CANONICAL_HOSTS, `www.${APEX_HOST}`])
const BACKEND_PREFIXES = ['/api', '/mcp', '/.well-known', '/ingest']
const HTML_TYPE = 'text/html; charset=utf-8'

const IMMUTABLE = 'public, max-age=31536000, immutable'
const REVALIDATE = 'public, max-age=0, must-revalidate'
const MEDIA = 'public, max-age=86400, stale-while-revalidate=604800'
const DASHBOARD_HTML = 'no-store, no-cache, must-revalidate, max-age=0'

/** Same policy the API sets on its own responses (Hono's `secureHeaders`). */
export const DASHBOARD_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Origin-Agent-Cluster': '?1',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-DNS-Prefetch-Control': 'off',
  'X-Download-Options': 'noopen',
  'X-Frame-Options': 'DENY',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'X-XSS-Protection': '0',
}

export function isBackendPath(pathname: string): boolean {
  return BACKEND_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

function isUnsafePath(raw: string, decoded: string): boolean {
  return (
    raw.startsWith('//') ||
    decoded.startsWith('//') ||
    raw.includes('\\') ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.split('/').some((segment) => segment.startsWith('.'))
  )
}

function mediaCacheControl(pathname: string): string {
  if (pathname.startsWith('/ui/assets/')) return IMMUTABLE
  return /^\/(fonts|images|screenshots|videos|favicon|apple-touch-icon)/.test(pathname)
    ? MEDIA
    : REVALIDATE
}

/** Files a marketing URL may refer to, most specific first. */
function siteCandidates(pathname: string): string[] {
  if (pathname.endsWith('/')) return [`/site${pathname}index.html`]
  const isFile = pathname === '/api/search' || pathname.split('/').at(-1)?.includes('.')
  const candidates = [`/site${pathname}`, `/site${pathname}/index.html`]
  return isFile ? candidates : candidates.reverse()
}

type ByteRange = { start: number; end: number }

function parseRange(header: string, size: number): ByteRange | 'unsatisfiable' | null {
  // Multiple ranges are optional to support; ignoring them means a full response.
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, first = '', last = ''] = match
  if (!first && !last) return null
  if (!first) {
    const length = Number(last)
    return length > 0 && size > 0
      ? { start: Math.max(0, size - length), end: size - 1 }
      : 'unsatisfiable'
  }
  const start = Number(first)
  const end = last ? Math.min(Number(last), size - 1) : size - 1
  if (last && Number(last) < start) return null
  return start < size ? { start, end } : 'unsatisfiable'
}

/** Cloudflare serves static files whole; video playback in Safari needs byte ranges. */
async function withRange(request: Request, file: Response): Promise<Response> {
  const requested = request.headers.get('Range')
  if (!requested || request.method !== 'GET' || file.status !== 200) return file
  const condition = request.headers.get('If-Range')
  if (condition && condition !== file.headers.get('ETag')) return file

  const body = await file.arrayBuffer()
  const headers = new Headers(file.headers)
  const range = parseRange(requested, body.byteLength)
  if (!range) return new Response(body, { headers })
  if (range === 'unsatisfiable') {
    headers.delete('Content-Length')
    headers.set('Content-Range', `bytes */${body.byteLength}`)
    return new Response(null, { status: 416, headers })
  }
  const slice = body.slice(range.start, range.end + 1)
  headers.set('Content-Length', String(slice.byteLength))
  headers.set('Content-Range', `bytes ${range.start}-${range.end}/${body.byteLength}`)
  return new Response(slice, { status: 206, headers })
}

export function createSiteHandler({ files, backend, surfaceOf, tlsEndsBefore }: SiteOptions) {
  const serve = async (
    request: Request,
    key: string,
    headers: Record<string, string>,
    status?: number
  ): Promise<Response | null> => {
    const found = await files.get(key, request)
    if (!found) return null
    const response = new Response(found.body, {
      status: found.status === 200 ? (status ?? 200) : found.status,
      headers: found.headers,
    })
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value)
    return response
  }

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    // Cloudflare hands over plain http as it is, so nobody else sends it to https.
    if (!tlsEndsBefore && url.protocol === 'http:' && PUBLIC_HOSTS.has(url.hostname)) {
      return new Response(null, {
        status: 301,
        headers: { Location: `https://${url.hostname}${url.pathname}${url.search}` },
      })
    }

    const surface = surfaceOf(url, request)
    if (surface === 'app' && isBackendPath(url.pathname)) return backend(request)

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } })
    }

    // Path and query are kept as they are, exactly like the redirect in place today.
    if (url.hostname === `www.${APEX_HOST}`) {
      const path = `/${url.pathname.replace(/^\/+/, '')}`
      return new Response(null, {
        status: 301,
        headers: { Location: `https://${APEX_HOST}${path}${url.search}` },
      })
    }

    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad request', { status: 400 })
    }
    if (isUnsafePath(url.pathname, pathname)) return new Response('Not found', { status: 404 })

    const headers: Record<string, string> =
      surface === 'app'
        ? { ...DASHBOARD_SECURITY_HEADERS }
        : { 'X-Content-Type-Options': 'nosniff' }
    if (!CANONICAL_HOSTS.has(url.hostname)) headers['X-Robots-Tag'] = 'noindex, nofollow'

    if (pathname.startsWith('/assets/')) {
      const asset = await serve(request, pathname, { ...headers, 'Cache-Control': IMMUTABLE })
      return asset ?? new Response('Not found', { status: 404, headers })
    }

    if (surface === 'app') {
      const file =
        pathname === '/' || pathname.endsWith('/')
          ? null
          : await serve(request, `/app${pathname}`, {
              ...headers,
              'Accept-Ranges': 'bytes',
              'Cache-Control': pathname.endsWith('.html')
                ? DASHBOARD_HTML
                : mediaCacheControl(pathname),
            })
      if (file) return withRange(request, file)
      // Everything else is a client-side route of the dashboard.
      const shell = await serve(request, '/app/index.html', {
        ...headers,
        'Cache-Control': DASHBOARD_HTML,
        'Content-Type': HTML_TYPE,
      })
      return shell ?? new Response('Dashboard is not built', { status: 503 })
    }

    // `/v2/` was a public preview of the current home page.
    if (pathname === '/v2/') {
      return new Response(null, { status: 308, headers: { ...headers, Location: '/' } })
    }
    // The component catalog loads its files relative to its own address.
    if (pathname === '/ui') {
      return new Response(null, {
        status: 308,
        headers: { ...headers, Location: `/ui/${url.search}` },
      })
    }
    for (const key of siteCandidates(pathname)) {
      const file = await serve(request, key, {
        ...headers,
        'Accept-Ranges': 'bytes',
        'Cache-Control': mediaCacheControl(pathname),
        ...(pathname === '/api/search' ? { 'Content-Type': 'application/json' } : {}),
      })
      if (file) return withRange(request, file)
    }

    // A 404 must never be answered with 304, so drop the caller's validators.
    const plain = new Request(url.href, { method: request.method })
    const missing = await serve(
      plain,
      '/site/404.html',
      { ...headers, 'Cache-Control': REVALIDATE },
      404
    )
    return missing ?? new Response('Not found', { status: 404, headers })
  }
}
