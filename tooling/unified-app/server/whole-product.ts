import { bunFiles } from '../../../apps/web/server/bun-files'
import { createSiteHandler } from '../../../apps/web/server/site'
import { createSurfaceSelector, surfaceSwitch } from './surface'

/**
 * Public site, dashboard and API from one process. `directory` holds the static files that
 * `apps/web/scripts/build-edge.ts` assembled.
 */
export function createWholeProduct(
  directory: string,
  backend: (request: Request) => Response | Promise<Response>
): (request: Request) => Response | Promise<Response> {
  const handle = createSiteHandler({
    files: bunFiles(directory),
    backend,
    surfaceOf: createSurfaceSelector(process.env.DURABULL_MARKETING_HOSTS),
  })
  return (request) => {
    const url = new URL(request.url)
    // Render asks with any of the service's hostnames, so possibly the public site's, which has
    // no API: it would answer 404 and no release would ever count as healthy.
    if (url.pathname === '/api/health') return backend(request)
    return surfaceSwitch(url) ?? handle(request)
  }
}
