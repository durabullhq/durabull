import { resolve, sep } from 'node:path'
import { isMarketingHost } from '../src/marketing/lib/hosts'

type FetchHandler = (request: Request) => Response | Promise<Response>

const CANONICAL_MARKETING_HOSTS = new Set(['durabull.io', 'www.durabull.io'])

export function isBackendPath(path: string) {
  return ['/api', '/mcp', '/.well-known', '/ingest'].some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  )
}

function hasUnsafePathSyntax(rawPathname: string, decodedPathname: string): boolean {
  return (
    rawPathname.startsWith('//') ||
    decodedPathname.startsWith('//') ||
    rawPathname.includes('\\') ||
    decodedPathname.includes('\\') ||
    decodedPathname.includes('\0') ||
    decodedPathname.split('/').some((part) => part.startsWith('.'))
  )
}

function needsTrailingSlash(pathname: string): boolean {
  return (
    pathname !== '/api/search' &&
    !pathname.endsWith('/') &&
    !pathname.split('/').at(-1)!.includes('.')
  )
}

function staticCacheControl(pathname: string): string {
  if (pathname.startsWith('/assets/') || pathname.startsWith('/ui/assets/')) {
    return 'public, max-age=31536000, immutable'
  }
  if (
    pathname.startsWith('/fonts/') ||
    pathname.startsWith('/images/') ||
    pathname.startsWith('/screenshots/') ||
    pathname.startsWith('/videos/') ||
    pathname.startsWith('/favicon') ||
    pathname.startsWith('/apple-touch-icon')
  ) {
    return 'public, max-age=86400, stale-while-revalidate=604800'
  }
  return 'public, max-age=0, must-revalidate'
}

function parseSingleByteRange(
  rangeHeader: string,
  size: number
): { start: number; end: number } | 'unsatisfiable' | null {
  if (!rangeHeader.startsWith('bytes=')) return null
  const spec = rangeHeader.slice('bytes='.length).trim()
  // Only handle single byte ranges; ignore multi-range headers cleanly (serve full 200).
  if (!spec || spec.includes(',')) return null
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return 'unsatisfiable'
  const [, startText, endText] = match
  if (!startText && !endText) return 'unsatisfiable'
  if (size <= 0) return 'unsatisfiable'

  let start: number
  let end: number
  if (!startText) {
    const suffixLength = Number.parseInt(endText, 10)
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return 'unsatisfiable'
    start = Math.max(0, size - suffixLength)
    end = size - 1
  } else {
    start = Number.parseInt(startText, 10)
    end = endText ? Math.min(Number.parseInt(endText, 10), size - 1) : size - 1
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= size ||
      start > end
    ) {
      return 'unsatisfiable'
    }
  }

  return { start, end }
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false
  if (header.trim() === '*') return true
  const normalizedTarget = etag.replace(/^W\//, '')
  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .includes(normalizedTarget)
}

/** A single origin, retaining the native backend's cookies, streaming and raw bodies. */
export function createUnifiedHandler(options: {
  api: FetchHandler
  pages: FetchHandler
  clientDirectory: string
  marketingDirectory?: string
}) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const hostname = url.hostname.toLowerCase()
    const marketing = !!options.marketingDirectory && isMarketingHost(hostname)
    const nonCanonicalMarketing = marketing && !CANONICAL_MARKETING_HOSTS.has(hostname)
    const root = resolve(marketing ? options.marketingDirectory! : options.clientDirectory)
    if (!marketing && isBackendPath(url.pathname)) return options.api(request)
    if (url.pathname === '/~marketing' || url.pathname.startsWith('/~marketing/')) {
      return new Response('Not found', { status: 404 })
    }

    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad request', { status: 400 })
    }
    if (hasUnsafePathSyntax(url.pathname, pathname)) {
      return new Response('Not found', { status: 404 })
    }

    // Preserve live production apex redirect (`www.durabull.io` -> `https://durabull.io`)
    // in a single hop, including trailing-slash normalization when applicable.
    if (marketing && hostname === 'www.durabull.io') {
      const targetPath = needsTrailingSlash(url.pathname) ? `${url.pathname}/` : url.pathname
      const safePath = `/${targetPath.replace(/^\/+/, '')}`
      const destination = new URL('https://durabull.io')
      destination.pathname = safePath
      destination.search = url.search
      return new Response(null, { status: 301, headers: { Location: destination.toString() } })
    }

    if (marketing && needsTrailingSlash(url.pathname)) {
      const safePath = `/${url.pathname.replace(/^\/+/, '')}/`
      return new Response(null, { status: 308, headers: { Location: safePath + url.search } })
    }

    const filename = resolve(root, `.${pathname}`)
    if (filename !== root && !filename.startsWith(`${root}${sep}`)) {
      return new Response('Not found', { status: 404 })
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      const assetRoot =
        marketing && pathname.startsWith('/assets/') ? resolve(options.clientDirectory) : root
      const file = Bun.file(
        resolve(assetRoot, `.${pathname}${marketing && pathname.endsWith('/') ? 'index.html' : ''}`)
      )
      if (filename !== root && (await file.exists())) {
        const size = file.size
        const etag = `W/"${size}-${Math.trunc(file.lastModified)}"`
        const cacheControl = staticCacheControl(pathname)
        const baseHeaders: Record<string, string> = {
          'Content-Type': pathname === '/api/search' ? 'application/json' : file.type,
          'Cache-Control': cacheControl,
          ETag: etag,
          'Accept-Ranges': 'bytes',
        }
        if (nonCanonicalMarketing) {
          baseHeaders['X-Robots-Tag'] = 'noindex, nofollow'
        }

        if (matchesIfNoneMatch(request.headers.get('if-none-match'), etag)) {
          return new Response(null, { status: 304, headers: baseHeaders })
        }

        const rangeHeader = request.headers.get('range')
        if (rangeHeader) {
          const parsedRange = parseSingleByteRange(rangeHeader, size)
          if (parsedRange === 'unsatisfiable') {
            return new Response(null, {
              status: 416,
              headers: {
                ...baseHeaders,
                'Content-Range': `bytes */${size}`,
              },
            })
          }
          if (parsedRange) {
            const { start, end } = parsedRange
            const length = end - start + 1
            return new Response(request.method === 'HEAD' ? null : file.slice(start, end + 1), {
              status: 206,
              headers: {
                ...baseHeaders,
                'Content-Range': `bytes ${start}-${end}/${size}`,
                'Content-Length': String(length),
              },
            })
          }
        }

        return new Response(request.method === 'HEAD' ? null : file, {
          headers: {
            ...baseHeaders,
            'Content-Length': String(size),
          },
        })
      }
      if (pathname.startsWith('/assets/')) return new Response('Not found', { status: 404 })
    }

    const response = await options.pages(request)
    // Clone headers so immutable Response objects (e.g., Response.redirect) never throw.
    const headers = new Headers(response.headers)
    // No shared caching of documents or server-function responses containing user data
    // or referencing container-specific hashed /assets/* bundles.
    headers.set('Cache-Control', 'private, no-store')
    if (nonCanonicalMarketing) {
      headers.set('X-Robots-Tag', 'noindex, nofollow')
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}
