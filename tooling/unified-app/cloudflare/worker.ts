import { Container, getContainer } from '@cloudflare/containers'
import {
  collectContainerEnv,
  isContainerFenced,
  sanitizeForwardRequest,
  shouldKeepContainerAwake,
} from './env-allowlist'

export interface UnifiedWorkerEnv {
  DURABULL_APP: DurableObjectNamespace<DurabullAppContainer>
  APP_BASE_URL?: string
  DURABULL_BACKGROUND_ENABLED?: string
  DURABULL_CONTAINER_FENCED?: string
  [key: string]: unknown
}

export const SINGLETON_INSTANCE_NAME = 'primary'

/**
 * Infrastructure-only Cloudflare Container lifecycle wrapper for Durabull's unified
 * Bun + TanStack Start server. All application logic, auth, API/MCP, SSR, and native
 * Redis/BullMQ TLS handling remain inside the Bun container on port 3000.
 */
export class DurabullAppContainer extends Container<UnifiedWorkerEnv> {
  defaultPort = 3000
  enableInternet = true
  sleepAfter = '15m'

  constructor(ctx: DurableObjectState<Record<string, never>>, env: UnifiedWorkerEnv) {
    super(ctx, env)
    this.envVars = collectContainerEnv(env)
  }

  override async onActivityExpired(): Promise<void> {
    // Active production runs in-process alert monitoring and billing lifecycle timers;
    // keep the singleton container awake unless background loops are explicitly disabled
    // or the deployment is fenced for rollback.
    if (shouldKeepContainerAwake(this.env)) {
      this.renewActivityTimeout()
      return
    }
    await super.onActivityExpired()
  }

  /**
   * Private Durable Object RPC used during rollback fencing (never exposed on public
   * HTTP routes). Signals SIGTERM, waits up to `timeoutMs` for clean DB shutdown,
   * and force-destroys if still running so Render cannot overlap with an active producer.
   */
  async stopForRollback(timeoutMs = 5_000): Promise<{ stopped: boolean }> {
    const container = this.ctx.container
    if (!container?.running) {
      return { stopped: true }
    }

    await this.stop('SIGTERM')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        container.monitor().catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }

    if (container.running) {
      await this.destroy()
    }

    return { stopped: !container.running }
  }
}

function buildHealthcheckRequest(env: UnifiedWorkerEnv): Request {
  const base =
    typeof env.APP_BASE_URL === 'string' && env.APP_BASE_URL.trim().length > 0
      ? env.APP_BASE_URL.trim()
      : 'https://app.durabull.io'
  return new Request(new URL('/api/health', base).toString(), { method: 'GET' })
}

export default {
  async fetch(request: Request, env: UnifiedWorkerEnv): Promise<Response> {
    const container = getContainer(env.DURABULL_APP, SINGLETON_INSTANCE_NAME)
    if (isContainerFenced(env)) {
      await container.stopForRollback()
      return new Response('Service temporarily fenced for rollback', {
        status: 503,
        headers: { 'Cache-Control': 'no-store' },
      })
    }
    return container.fetch(sanitizeForwardRequest(request))
  },

  async scheduled(_controller: ScheduledController, env: UnifiedWorkerEnv): Promise<void> {
    const container = getContainer(env.DURABULL_APP, SINGLETON_INSTANCE_NAME)
    if (isContainerFenced(env)) {
      await container.stopForRollback()
      return
    }
    if (!shouldKeepContainerAwake(env)) return
    const response = await container.fetch(buildHealthcheckRequest(env))
    if (!response.ok) {
      throw new Error(`Durabull container health keep-alive failed with status ${response.status}`)
    }
  },
}
