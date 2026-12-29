import { spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDb } from '@durabull/dal'
import { env } from '@durabull/env'
import { drainBackgroundTasks } from '../lib/background-tasks'
import { findKvBinary } from './kv-store'
import { PressureGauge } from './pressure'
import { setDemoDirectory } from './registry'

export const APP = 'http://localhost'
export const DEMO = 'http://demo.localhost'

/**
 * These tests need a real store, because the store is what keeps the accounts apart. CI has one and
 * sets `DURABULL_TEST_REQUIRE_KV`, so that they can never be skipped there without anybody noticing.
 */
export const hasKvStore = findKvBinary() !== null
if (!hasKvStore && process.env.DURABULL_TEST_REQUIRE_KV) {
  throw new Error('Neither valkey-server nor redis-server is installed')
}

type Env = Record<string, unknown>

/** The whole API with demo accounts, a database of its own and a real KV store. */
export async function startTestServer(settings: Env = {}) {
  const mutableEnv = env as unknown as Env
  const original = { ...mutableEnv }
  const originalDirectory = process.env.DURABULL_PGLITE_DIR
  const directory = await mkdtemp(join(tmpdir(), 'durabull-demo-test-'))
  await closeDb()
  process.env.DURABULL_PGLITE_DIR = directory
  Object.assign(mutableEnv, {
    DATABASE_URL: undefined,
    APP_BASE_URL: APP,
    DURABULL_AUTHLESS: false,
    DURABULL_REDIS_URL_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    BETTER_AUTH_SECRET: 'only-for-tests-'.repeat(3),
    DURABULL_DEMO_HOST: 'demo.localhost',
    DURABULL_DEMO_ACCOUNTS: 3,
    // The test process holds more than a server does.
    DURABULL_DEMO_MEMORY_MB: 16_384,
    ...settings,
  })
  // CI runs all test files at once, which delays this process so much that it would turn visitors
  // away. Without the timer the gauge only looks at the memory.
  const timer = spyOn(PressureGauge.prototype, 'start').mockImplementation(() => {})
  const { createApiApp } = await import('../app')
  const { app } = await createApiApp({ enableLogging: false })

  return {
    app,
    async stop() {
      await drainBackgroundTasks(20_000)
      setDemoDirectory(null)
      timer.mockRestore()
      await closeDb()
      for (const key of Object.keys(mutableEnv)) if (!(key in original)) delete mutableEnv[key]
      Object.assign(mutableEnv, original)
      if (originalDirectory === undefined) delete process.env.DURABULL_PGLITE_DIR
      else process.env.DURABULL_PGLITE_DIR = originalDirectory
      await rm(directory, { recursive: true, force: true })
    },
  }
}

export type TestServer = Awaited<ReturnType<typeof startTestServer>>

export interface Answer {
  status: number
  // biome-ignore lint/suspicious/noExplicitAny: every route answers with something else
  body: any
  headers: Headers
}

export async function send(
  { app }: TestServer,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<Answer> {
  const response = await app.request(url, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // Not every answer is JSON.
  }
  return { status: response.status, body, headers: response.headers }
}

/** A visitor of the demo, with the browser's cookie and the page's origin. */
export async function visit(server: TestServer) {
  const started = await send(server, `${DEMO}/api/demo/start`, {
    method: 'POST',
    headers: { Origin: APP },
  })
  const cookie = started.headers.get('set-cookie')?.split(';')[0] ?? ''
  const call = (method: string, path: string, body?: unknown, headers = {}) =>
    send(server, `${DEMO}${path}`, {
      method,
      body,
      headers: { Cookie: cookie, ...(method === 'GET' ? {} : { Origin: DEMO }), ...headers },
    })
  const connections = await call('GET', '/api/connections')
  const session = await call('GET', '/api/session')
  return {
    started,
    cookie,
    call,
    connectionId: connections.body.connections?.[0]?.id as string,
    organization: session.body.organization as { id: string; name: string; slug: string },
    userId: session.body.user?.id as string,
  }
}
