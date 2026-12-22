import { createReadStream, existsSync, statSync } from 'node:fs'
import { cp, rm } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import mdx from 'fumadocs-mdx/vite'
import { defineConfig, isRunnableDevEnvironment, type Plugin } from 'vite'
import * as contentConfig from './marketing-source.config'
import { docsDirectory, docsFrom } from './scripts/docs-directory'
import { isMarketingHost } from './src/marketing/lib/hosts'
import spa, { createSharedWebPlugins } from './vite.config'

const DEV_MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
}

function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const { hostname } = new URL(rawUrl)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
  } catch {
    return false
  }
}

function requestHostname(hostHeader: string | undefined): string {
  if (!hostHeader) return ''
  return hostHeader.split(':')[0]?.trim().toLowerCase() ?? ''
}

function copyMarketingPublicPlugin(): Plugin {
  const webRoot = resolve(import.meta.dirname)
  const marketingPublicRoot = resolve(webRoot, '.marketing-public')
  return {
    name: 'durabull-marketing-public',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next()
        if (!isMarketingHost(requestHostname(req.headers.host))) return next()
        const rawUrl = req.url ?? '/'
        const pathname = rawUrl.split('?')[0] ?? '/'
        let decoded: string
        try {
          decoded = decodeURIComponent(pathname)
        } catch {
          return next()
        }
        if (
          decoded.startsWith('//') ||
          decoded.includes('\\') ||
          decoded.includes('\0') ||
          decoded.split('/').some((part) => part.startsWith('.'))
        ) {
          return next()
        }
        const candidate = resolve(
          marketingPublicRoot,
          `.${decoded}${decoded.endsWith('/') ? 'index.html' : ''}`
        )
        if (
          candidate !== marketingPublicRoot &&
          candidate.startsWith(`${marketingPublicRoot}${sep}`) &&
          existsSync(candidate) &&
          statSync(candidate).isFile()
        ) {
          const contentType =
            decoded === '/api/search'
              ? 'application/json; charset=utf-8'
              : (DEV_MIME_TYPES[extname(candidate).toLowerCase()] ?? 'application/octet-stream')
          res.setHeader('Content-Type', contentType)
          if (req.method === 'HEAD') {
            res.end()
            return
          }
          createReadStream(candidate).pipe(res)
          return
        }
        next()
      })
    },
    async closeBundle() {
      const target = join(webRoot, 'dist-start/marketing-public')
      // Files from an earlier build must not be published again.
      await rm(target, { recursive: true, force: true })
      await cp(marketingPublicRoot, target, { recursive: true })
    },
  }
}

/**
 * Work around Bun isolated peer-hash duplication of vite@7.3.1 where
 * @tanstack/start-plugin-core's `instanceof RunnableDevEnvironment` check
 * skips installing its dev SSR middleware. Runs after tanstackStart() so it
 * only activates when Start's own dev middleware was skipped.
 */
function devSsrFallbackPlugin(): Plugin {
  return {
    name: 'durabull-dev-ssr-fallback',
    configureServer(server) {
      return () => {
        const serverEnv = server.environments.ssr
        if (!serverEnv || !isRunnableDevEnvironment(serverEnv)) return
        const handleName = (handle: unknown) => (typeof handle === 'function' ? handle.name : '')
        const staticIndex = server.middlewares.stack.findIndex(
          (layer) => handleName(layer.handle) === 'viteServeStaticMiddleware'
        )
        const alreadyInstalled =
          staticIndex >= 0 &&
          server.middlewares.stack
            .slice(staticIndex + 1)
            .some((layer) => handleName(layer.handle) !== 'viteErrorMiddleware')
        if (alreadyInstalled) return

        server.middlewares.use(async (req, res, next) => {
          try {
            const rawPath = (req as { originalUrl?: string }).originalUrl ?? req.url ?? '/'
            const host = req.headers.host ?? 'localhost'
            const method = req.method ?? 'GET'
            const headers = new Headers()
            for (const [key, value] of Object.entries(req.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) headers.append(key, item)
              } else if (typeof value === 'string') {
                headers.set(key, value)
              }
            }
            const hasBody = method !== 'GET' && method !== 'HEAD'
            const body = hasBody
              ? await new Promise<Buffer>((resolveBody, rejectBody) => {
                  const chunks: Buffer[] = []
                  req.on('data', (chunk: Buffer) => chunks.push(chunk))
                  req.on('end', () => resolveBody(Buffer.concat(chunks)))
                  req.on('error', rejectBody)
                })
              : undefined

            const webReq = new Request(`http://${host}${rawPath}`, {
              method,
              headers,
              body: body ? new Uint8Array(body) : undefined,
            })
            const entry = (await serverEnv.runner.import(
              'virtual:tanstack-start-server-entry'
            )) as { default: { fetch: (request: Request) => Promise<Response> } }
            const webRes = await entry.default.fetch(webReq)
            res.statusCode = webRes.status
            for (const [key, value] of webRes.headers.entries()) {
              res.setHeader(key, value)
            }
            const setCookies = webRes.headers.getSetCookie?.() ?? []
            if (setCookies.length > 0) {
              res.setHeader('set-cookie', setCookies)
            }
            const payload = Buffer.from(await webRes.arrayBuffer())
            res.end(payload)
          } catch (error) {
            next(error)
          }
        })
      }
    },
  }
}

// Unified TanStack Start build serving public SSR pages + dashboard + native API.
// Render, Electron, and self-hosted SPA keep using vite.config.ts -> dist/.
export default defineConfig(({ command }) => {
  // Never load repo-root .env or fall back to APP_BASE_URL for public marketing URLs:
  // local developer .env files commonly set APP_BASE_URL=http://localhost:5173.
  const first = (...keys: string[]) => keys.map((key) => process.env[key]?.trim()).find(Boolean)
  const publicEnvironment = {
    WEB_APP_URL: first('NEXT_PUBLIC_WEB_APP_URL') || 'https://app.durabull.io',
    SITE_URL: first('NEXT_PUBLIC_SITE_URL') || 'https://durabull.io',
    POSTHOG_KEY: first('NEXT_PUBLIC_POSTHOG_KEY', 'POSTHOG_KEY') || '',
    GA_MEASUREMENT_ID: first('NEXT_PUBLIC_GA_MEASUREMENT_ID', 'GA_MEASUREMENT_ID') || '',
  }

  if (
    command === 'build' &&
    process.env.DURABULL_ALLOW_LOCALHOST_PUBLIC_URLS !== 'true' &&
    (isLocalhostUrl(publicEnvironment.WEB_APP_URL) || isLocalhostUrl(publicEnvironment.SITE_URL))
  ) {
    throw new Error(
      `Refusing to bake localhost public URLs into production Start build (WEB_APP_URL=${publicEnvironment.WEB_APP_URL}, SITE_URL=${publicEnvironment.SITE_URL}). Set DURABULL_ALLOW_LOCALHOST_PUBLIC_URLS=true only for local testing.`
    )
  }

  const marketingProxyBypass = (req: { headers: { host?: string }; url?: string }) =>
    isMarketingHost(requestHostname(req.headers.host)) ? (req.url ?? '/') : undefined

  const spaProxy = spa.server?.proxy ?? {}
  const startProxy = Object.fromEntries(
    Object.entries(spaProxy).map(([prefix, entry]) => [
      prefix,
      typeof entry === 'string'
        ? { target: entry, bypass: marketingProxyBypass }
        : { ...entry, bypass: marketingProxyBypass },
    ])
  )

  return {
    ...spa,
    server: {
      ...spa.server,
      proxy: startProxy,
    },
    resolve: { alias: {} },
    define: {
      ...spa.define,
      __DURABULL_START__: 'true',
      ...Object.fromEntries(
        Object.entries(publicEnvironment).map(([name, value]) => [
          `process.env.NEXT_PUBLIC_${name}`,
          JSON.stringify(value),
        ])
      ),
    },
    build: { outDir: 'dist-start' },
    plugins: [
      copyMarketingPublicPlugin(),
      docsFrom(docsDirectory()),
      mdx(contentConfig, {
        configPath: './marketing-source.config.ts',
        outDir: './.marketing-source',
      }),
      ...createSharedWebPlugins(),
      tanstackStart({ router: { routeFileIgnorePattern: '\\.(test|spec)\\.' } }),
      viteReact(),
      devSsrFallbackPlugin(),
    ],
  }
})
