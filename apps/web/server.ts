import { join } from 'node:path'
import { onServerShutdown } from '../api/src/lib/background-tasks'
import { createUnifiedHandler } from './server/handler'
import { isMarketingHost } from './src/marketing/lib/hosts'

if (process.env.DURABULL_REQUIRE_DATABASE === '1' && !process.env.DATABASE_URL) {
  throw new Error(
    'This deployment requires durable external PostgreSQL; ephemeral PGlite is not supported'
  )
}
const { default: backend } = await import('../api/src/index')

// The Start build exports a standard fetch handler. Bun retains the native Redis TLS
// behavior proven in Cloudflare Containers. Existing Render/Electron entrypoints stay.
const runtime = process.env.DURABULL_WEB_RUNTIME ?? 'start'
if (runtime !== 'start' && runtime !== 'spa') throw new Error('Invalid DURABULL_WEB_RUNTIME')
const clientDirectory = join(import.meta.dir, 'dist-start/client')
const pages = (await import('./dist-start/server/server.js')).default
const startHandler = createUnifiedHandler({
  api: (request) => backend.fetch(request),
  pages: (request) => pages.fetch(request),
  clientDirectory,
  marketingDirectory: join(import.meta.dir, 'dist-start/marketing-public'),
})
const spaHandler = createUnifiedHandler({
  api: (request) => backend.fetch(request),
  pages: () => new Response(Bun.file(join(import.meta.dir, 'dist/index.html'))),
  clientDirectory: join(import.meta.dir, 'dist'),
})
const fetch = (request: Request) =>
  runtime === 'start' || isMarketingHost(new URL(request.url).hostname)
    ? startHandler(request)
    : spaHandler(request)

export const serverOptions = { port: Number(process.env.PORT ?? 3000), fetch }
if (import.meta.main) {
  const server = Bun.serve(serverOptions)
  onServerShutdown(() => server.stop(false))
}
