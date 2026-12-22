import {
  holdBackgroundOwnership,
  onServerShutdown,
} from '../../../apps/api/src/lib/background-tasks'
import {
  ACTIVATE_PATH,
  type ContainerStatus,
  HOLD_BACKGROUND_KEY,
  READY_PATH,
} from '../cloudflare/contract'
import buildInfo from './build-info.json'
import { planDemo, superviseDemo } from './demo'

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

  // Report the build the browser bundles were made from, so clients see one version.
  for (const [key, value] of Object.entries(buildInfo as Record<string, string>)) {
    process.env[key] ||= value
  }

  let release = process.env[HOLD_BACKGROUND_KEY] === 'true' ? holdBackgroundOwnership() : null
  let demo: ContainerStatus['demo'] = 'off'

  // Importing the API connects to PostgreSQL, applies migrations and starts the
  // background jobs. Listening only starts afterwards, so an accepted connection
  // always means the process is ready.
  const { default: api } = await import('../../../apps/api/src/index')

  const server = Bun.serve({
    port: Number(process.env.PORT ?? 3000),
    hostname: '0.0.0.0',
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    // The Worker never forwards these paths, so only the Durable Object can reach them.
    routes: {
      [READY_PATH]: (_request, self) =>
        Response.json({
          pending: Math.max(0, self.pendingRequests - 1),
          held: release !== null,
          demo,
        } satisfies ContainerStatus),
      [ACTIVATE_PATH]: {
        POST: () => {
          release?.()
          release = null
          return new Response(null, { status: 204 })
        },
      },
    },
    fetch: api.fetch,
  })

  onServerShutdown(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        server.stop(false),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            void server.stop(true)
            resolve()
          }, HTTP_GRACE_MS)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  })

  // The demo is a showcase: whatever goes wrong with it must never affect the product.
  try {
    const plan = planDemo(process.env)
    if (plan) {
      const supervisor = superviseDemo(plan)
      onServerShutdown(supervisor.stop)
      demo = 'starting'
      void supervisor.seeded.then(() => {
        demo = 'ready'
      })
    }
  } catch (error) {
    console.error(
      '[demo] Not started:',
      error instanceof Error ? error.message : 'invalid configuration'
    )
  }
}
