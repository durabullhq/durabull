import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { onServerShutdown } from '../api/src/lib/background-tasks'
import { createUnifiedHandler } from './server/handler'
import { isMarketingHost } from './src/marketing/lib/hosts'

// Hydrate immutable build metadata produced alongside dist-start/dist so server
// build-info matches the browser bundles in both local Docker and Wrangler builds.
const buildInfoPath = join(import.meta.dir, 'dist-start/build-info.json')
if (existsSync(buildInfoPath)) {
  try {
    const metadata = JSON.parse(readFileSync(buildInfoPath, 'utf8')) as Record<string, string>
    for (const key of [
      'DURABULL_APP_VERSION',
      'DURABULL_BUILD_ID',
      'DURABULL_BUILD_TIME',
      'DURABULL_RELEASE_CHANNEL',
    ]) {
      if (!process.env[key] && metadata[key]) {
        process.env[key] = metadata[key]
      }
    }
  } catch {
    // Non-fatal: fall back to runtime env / package.json version.
  }
}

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
  onServerShutdown(async () => {
    // Give active requests a brief grace period, then force-close open SSE/MCP
    // connections so shutdown always reaches closeDb() within budget.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        server.stop(false),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            void server.stop(true)
            resolve()
          }, 1_500)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  })
}
