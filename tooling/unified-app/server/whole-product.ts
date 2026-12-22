import { bunFiles } from '../../../apps/web/server/bun-files'
import { createSiteHandler } from '../../../apps/web/server/site'
import { createSurfaceSelector, surfaceSwitch } from '../cloudflare/surface'

/**
 * Public site, dashboard and API from one process, for platforms that run a single container.
 * `directory` holds the files that Cloudflare would serve from its edge.
 */
export function createWholeProduct(
  directory: string,
  backend: (request: Request) => Response | Promise<Response>
): (request: Request) => Response | Promise<Response> {
  const handle = createSiteHandler({
    files: bunFiles(directory),
    backend,
    surfaceOf: createSurfaceSelector(process.env.DURABULL_MARKETING_HOSTS),
    tlsEndsBefore: true,
  })
  return (request) => {
    const url = new URL(request.url)
    // Render asks with any of the service's hostnames, so possibly the public site's, which has
    // no API: it would answer 404 and no release would ever count as healthy.
    if (url.pathname === '/api/health') return backend(request)
    return surfaceSwitch(url) ?? handle(request)
  }
}
