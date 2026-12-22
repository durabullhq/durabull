/**
 * Runs the whole product in one Bun process: static files, dashboard and API.
 * Production splits the same parts between Cloudflare's edge and a container
 * (tooling/unified-app); this entry is for local runs and browser tests.
 *
 * Needs `bun run build:edge` first. `localhost` serves the public site and
 * `127.0.0.1` the dashboard, unless DURABULL_MARKETING_HOSTS says otherwise.
 */
import { join } from 'node:path'
import { onServerShutdown } from '../api/src/lib/background-tasks'
import { bunFiles } from './server/bun-files'
import { createSiteHandler } from './server/site'
import { isMarketingHost } from './src/marketing/lib/hosts'

const { default: api } = await import('../api/src/index')

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  idleTimeout: 255,
  fetch: createSiteHandler({
    files: bunFiles(join(import.meta.dir, 'dist-edge/public')),
    backend: (request) => api.fetch(request),
    surfaceOf: ({ hostname }) => (isMarketingHost(hostname) ? 'site' : 'app'),
  }),
})
onServerShutdown(() => server.stop(true))
