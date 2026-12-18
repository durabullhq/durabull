import { resolve, sep } from 'node:path'
import { isMarketingHost } from '../src/marketing/lib/hosts'

type FetchHandler = (request: Request) => Response | Promise<Response>

export function isBackendPath(path: string) {
  return ['/api', '/mcp', '/.well-known', '/ingest'].some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  )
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
    const marketing = !!options.marketingDirectory && isMarketingHost(url.hostname)
    const root = resolve(marketing ? options.marketingDirectory! : options.clientDirectory)
    if (!marketing && isBackendPath(url.pathname)) return options.api(request)
    if (url.pathname === '/~marketing' || url.pathname.startsWith('/~marketing/'))
      return new Response('Not found', { status: 404 })
    if (
      marketing &&
      url.pathname !== '/api/search' &&
      !url.pathname.endsWith('/') &&
      !url.pathname.split('/').at(-1)!.includes('.')
    ) {
      url.pathname += '/'
      return new Response(null, { status: 308, headers: { Location: url.pathname + url.search } })
    }

    let pathname: string
    try {
      pathname = decodeURIComponent(url.pathname)
    } catch {
      return new Response('Bad request', { status: 400 })
    }
    if (pathname.includes('\0') || pathname.split('/').some((part) => part.startsWith('.'))) {
      return new Response('Not found', { status: 404 })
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
        return new Response(request.method === 'HEAD' ? null : file, {
          headers: {
            'Content-Type': pathname === '/api/search' ? 'application/json' : file.type,
            'Cache-Control': pathname.startsWith('/assets/')
              ? 'public, max-age=31536000, immutable'
              : 'public, max-age=0, must-revalidate',
          },
        })
      }
      if (pathname.startsWith('/assets/')) return new Response('Not found', { status: 404 })
    }
    const response = await options.pages(request)
    // No shared caching of documents or server-function responses containing user data.
    response.headers.set('Cache-Control', 'private, no-store')
    return response
  }
}
