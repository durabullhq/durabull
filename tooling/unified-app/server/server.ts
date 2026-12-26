import { resolve } from 'node:path'
import type { Server } from 'bun'
import { ConnectorGateway, type ConnectorSocketData } from '../../../apps/api/src/connector/gateway'
import { backgroundWorkSettled, onServerShutdown } from '../../../apps/api/src/lib/background-tasks'
import buildInfo from './build-info.json'
import { createWholeProduct } from './whole-product'

/**
 * Bun closes a connection after `idleTimeout` seconds without a byte in either
 * direction, and that includes the time a handler spends thinking. The default
 * of 10 seconds cuts off slow queue scans and quiet MCP streams. 255 is the maximum.
 */
const IDLE_TIMEOUT_SECONDS = 255
/** Time open responses get to finish after SIGTERM before their sockets are closed. */
const HTTP_GRACE_MS = 1_500

export async function startServer(): Promise<void> {
  if (!process.env.DATABASE_URL?.trim()) {
    throw new Error(
      'This deployment requires durable external PostgreSQL; ephemeral PGlite is not supported'
    )
  }

  const publicDirectory = process.env.DURABULL_PUBLIC_DIR?.trim()
  if (!publicDirectory) {
    throw new Error('DURABULL_PUBLIC_DIR has to name the directory with the static files')
  }

  // Report the build the browser bundles were made from, so clients see one version.
  for (const [key, value] of Object.entries(buildInfo as Record<string, string>)) {
    process.env[key] ||= value
  }

  // Importing the API connects to PostgreSQL, applies migrations and starts the
  // background jobs. Listening only starts afterwards, so an accepted connection
  // always means the process is ready.
  const { app, connectorGateway: connectors } = await import('../../../apps/api/src/index')

  const product = createWholeProduct(resolve(publicDirectory), (request) => app.fetch(request))
  const server = Bun.serve({
    port: Number(process.env.PORT ?? 3000),
    hostname: '0.0.0.0',
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    ...(connectors
      ? {
          // Before anything else: an upgrade needs the original request and has no response.
          fetch: (request: Request, server: Server<ConnectorSocketData>) =>
            ConnectorGateway.handles(request)
              ? connectors.upgrade(request, server)
              : product(request),
          websocket: connectors.websocket,
        }
      : { fetch: product }),
  })

  onServerShutdown(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        server.stop(false),
        new Promise<void>((resolve) => {
          timer = setTimeout(async () => {
            // Closing everything includes the connectors, which jobs in progress still need. The
            // caller limits how long all of this may take.
            if (connectors?.hasConnections) await backgroundWorkSettled()
            void server.stop(true)
            resolve()
          }, HTTP_GRACE_MS)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  })
}
