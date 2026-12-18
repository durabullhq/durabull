import { Container, getContainer } from '@cloudflare/containers'
import { collectContainerEnv, shouldKeepContainerAwake } from './env-allowlist'

export interface UnifiedWorkerEnv {
  DURABULL_APP: DurableObjectNamespace<DurabullAppContainer>
  APP_BASE_URL?: string
  DURABULL_BACKGROUND_ENABLED?: string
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
    // (for example, pre-cutover standby while Render still owns background work).
    if (shouldKeepContainerAwake(this.env)) {
      this.renewActivityTimeout()
      return
    }
    await super.onActivityExpired()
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
    return container.fetch(request)
  },

  async scheduled(_controller: ScheduledController, env: UnifiedWorkerEnv): Promise<void> {
    if (!shouldKeepContainerAwake(env)) return
    const container = getContainer(env.DURABULL_APP, SINGLETON_INSTANCE_NAME)
    const response = await container.fetch(buildHealthcheckRequest(env))
    if (!response.ok) {
      throw new Error(`Durabull container health keep-alive failed with status ${response.status}`)
    }
  },
}
