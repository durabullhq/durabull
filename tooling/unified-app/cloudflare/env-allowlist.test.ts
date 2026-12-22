import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import {
  collectContainerEnv,
  CONTAINER_ENV_KEYS,
  containerInstance,
  databaseUrlProblems,
  isContainerFenced,
  missingSettings,
  publicBuild,
  resolveDeployPublicEnv,
  secretsToCopy,
  shouldKeepContainerAwake,
} from './env-allowlist'

const root = resolve(import.meta.dir, '../../..')

/** Read by code that ships in the container, but deliberately not configurable there. */
const NOT_FORWARDED: Record<string, string> = {
  ASSET_PRELOAD_MAX_SIZE: 'static files are served at the edge',
  ASSET_PRELOAD_VERBOSE_LOGGING: 'static files are served at the edge',
  CI: 'set by build systems only',
  DATABASE_SSL: 'unused',
  DURABULL_APP_VERSION: 'compiled into the executable',
  DURABULL_AUTHLESS: 'self-hosted mode; would disable sign-in',
  DURABULL_BACKGROUND_LEASE: 'Render only; here the rollout object decides who runs the jobs',
  DURABULL_BUILD_ID: 'compiled into the executable',
  DURABULL_BUILD_TIME: 'compiled into the executable',
  DURABULL_ENV_CONNECTIONS: 'self-hosted mode',
  DURABULL_MIGRATIONS_DIR: 'fixed by the image',
  DEMO_HEALTH_MAX_AGE_HOURS: 'the demo is not part of production',
  DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING: 'the demo is not part of production',
  DURABULL_PGLITE_DIR: 'the container always uses PostgreSQL',
  DURABULL_REDIS_PORT: 'local development',
  DURABULL_REDIS_URL_DEFAULT: 'self-hosted mode',
  DURABULL_RELEASE_CHANNEL: 'compiled into the executable',
  DURABULL_SHUTDOWN_DRAIN_MS: 'Render only, where a deploy stops the old release while it works',
  GITHUB_SHA: 'set by build systems only',
  MCP_AUTHLESS_BEARER_TOKEN: 'self-hosted mode',
  RENDER: 'set by Render only',
  VERCEL_GIT_COMMIT_SHA: 'set by build systems only',
}

async function variablesReadByTheContainer(): Promise<Set<string>> {
  const found = new Set<string>()
  const schema = await Bun.file(resolve(root, 'tooling/env/src/index.ts')).text()
  for (const [, name = ''] of schema.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)) found.add(name)

  const sources = new Bun.Glob(
    '{apps/api/src,packages/{analytics,auth,billing,dal,email,mcp,utils}/src}/**/*.{ts,tsx}'
  )
  for await (const file of sources.scan({ cwd: root })) {
    if (/\.test\.|test-preload|\/client\.ts$/.test(file) && !file.includes('/db/client.ts')) {
      continue
    }
    const source = await Bun.file(resolve(root, file)).text()
    for (const [, name = ''] of source.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
      found.add(name)
    }
  }
  return found
}

test('every variable the application reads is forwarded or excluded on purpose', async () => {
  const known = new Set<string>([...CONTAINER_ENV_KEYS, ...Object.keys(NOT_FORWARDED)])
  const read = await variablesReadByTheContainer()
  expect(read.size).toBeGreaterThan(60)
  expect([...read].filter((name) => !known.has(name)).sort()).toEqual([])
})

test('forwards allowlisted non-empty strings and nothing else', () => {
  expect(
    collectContainerEnv({
      DATABASE_URL: 'postgres://db.example/durabull',
      STRIPE_SECRET_KEY: '',
      DURABULL_APP: { idFromName: () => ({}) },
      SOMETHING_INTERNAL: 'must-not-forward',
    })
  ).toEqual({ DATABASE_URL: 'postgres://db.example/durabull', TRUST_PROXY: 'true' })
  expect(collectContainerEnv({ TRUST_PROXY: 'false' }).TRUST_PROXY).toBe('false')
})

test('names the settings without which the container cannot start', () => {
  const complete = {
    DATABASE_URL: 'postgres://db',
    BETTER_AUTH_SECRET: 'a',
    DURABULL_REDIS_URL_ENCRYPTION_KEY: 'b',
    DURABULL_SECRET_ENCRYPTION_KEY: 'c',
  }
  expect(missingSettings(complete)).toEqual([])
  expect(missingSettings({ ...complete, DATABASE_URL: ' ', BETTER_AUTH_SECRET: undefined })).toEqual([
    'DATABASE_URL',
    'BETTER_AUTH_SECRET',
  ])
})

describe("copying another platform's settings", () => {
  const render = {
    DATABASE_URL: 'postgres://db',
    BETTER_AUTH_SECRET: 'a',
    DURABULL_REDIS_URL_ENCRYPTION_KEY: 'b',
    DURABULL_SECRET_ENCRYPTION_KEY: 'c',
    DATABASE_MIGRATION_URL: '',
    APP_BASE_URL: 'https://app.durabull.io',
    STRIPE_SECRET_KEY: 'd',
    RESEND_API_KEY: 'e',
    WORKLOAD_REDIS_URL: 'redis://render',
    RENDER_REGION: 'oregon',
  }

  test('the test deployment gets nothing that could reach customers', () => {
    const { secrets, missing, ignored } = secretsToCopy(render, 'test', {})
    expect(Object.keys(secrets).sort()).toEqual([
      'BETTER_AUTH_SECRET',
      'DATABASE_URL',
      'DURABULL_REDIS_URL_ENCRYPTION_KEY',
      'DURABULL_SECRET_ENCRYPTION_KEY',
    ])
    expect(missing).toEqual([])
    expect(ignored).toContain('STRIPE_SECRET_KEY')
  })

  test('production gets everything the application reads and wrangler.jsonc does not set', () => {
    const { secrets, missing } = secretsToCopy(
      { ...render, BETTER_AUTH_SECRET: undefined },
      'production',
      { APP_BASE_URL: 'https://app.durabull.io' }
    )
    expect(secrets).toMatchObject({ STRIPE_SECRET_KEY: 'd', RESEND_API_KEY: 'e' })
    for (const key of ['APP_BASE_URL', 'WORKLOAD_REDIS_URL', 'RENDER_REGION']) {
      expect(secrets).not.toHaveProperty(key)
    }
    expect(missing).toEqual(['BETTER_AUTH_SECRET'])
  })

  test('recognises database addresses that cannot work in the container', () => {
    const base = 'postgresql://user:pass@db.example.com:5432/postgres'
    expect(databaseUrlProblems(`${base}?sslmode=verify-full`)).toEqual([])
    expect(databaseUrlProblems(`${base}?sslrootcert=system`)).toHaveLength(1)
    expect(databaseUrlProblems(`${base}?sslrootcert=/root/ca.pem`)).toHaveLength(1)
    expect(databaseUrlProblems('postgres://user:pass@dpg-abc-a/db')).toHaveLength(1)
    expect(databaseUrlProblems('not an address')).toHaveLength(1)
  })
})

test('stays awake unless it is a standby or fenced', () => {
  expect(shouldKeepContainerAwake({})).toBe(true)
  expect(shouldKeepContainerAwake({ DURABULL_BACKGROUND_ENABLED: 'true' })).toBe(true)
  for (const value of ['false', '0', 'n']) {
    expect(shouldKeepContainerAwake({ DURABULL_BACKGROUND_ENABLED: value })).toBe(false)
  }
  expect(shouldKeepContainerAwake({ DURABULL_CONTAINER_FENCED: 'true' })).toBe(false)
  expect(isContainerFenced({ DURABULL_CONTAINER_FENCED: 'true' })).toBe(true)
  expect(isContainerFenced({})).toBe(false)
})

test('container size can be tuned but never becomes invalid', () => {
  expect(containerInstance({})).toEqual({ vcpu: 0.5, memoryMib: 512, diskMb: 2000 })
  expect(
    containerInstance({ DURABULL_CONTAINER_VCPU: '1', DURABULL_CONTAINER_MEMORY_MIB: 'lots' })
  ).toEqual({ vcpu: 1, memoryMib: 512, diskMb: 2000 })
})

describe('public addresses baked into a build', () => {
  test('production uses the real domains', () => {
    for (const args of [['--env', 'production'], ['--env=production'], ['-e', 'production']]) {
      expect(resolveDeployPublicEnv(args)).toEqual({
        target: 'production',
        env: {
          NEXT_PUBLIC_SITE_URL: 'https://durabull.io',
          NEXT_PUBLIC_WEB_APP_URL: 'https://app.durabull.io',
        },
      })
    }
  })

  test('a test deployment links to itself', () => {
    const origin = 'https://durabull-unified.someone.workers.dev'
    expect(resolveDeployPublicEnv([], { APP_BASE_URL: origin })).toMatchObject({
      target: 'test',
      env: { NEXT_PUBLIC_SITE_URL: 'https://durabull.io', NEXT_PUBLIC_WEB_APP_URL: origin },
    })
  })

  test('a test deployment never reports into the production analytics', () => {
    const vars = {
      NEXT_PUBLIC_POSTHOG_KEY: 'EXAMPLE',
      POSTHOG_KEY: 'EXAMPLE',
      NEXT_PUBLIC_GA_MEASUREMENT_ID: 'EXAMPLE',
      GA_MEASUREMENT_ID: 'EXAMPLE',
    }
    const origin = 'https://durabull-unified.someone.workers.dev'
    const inBuild = { ...vars, ...resolveDeployPublicEnv([], { APP_BASE_URL: origin }).env }
    expect(Object.values(inBuild).join()).not.toContain('EXAMPLE')
    expect(publicBuild(inBuild)).toBe(`${origin} without analytics`)

    const production = { ...vars, ...resolveDeployPublicEnv(['--env', 'production']).env }
    expect(publicBuild(production)).toBe('https://app.durabull.io with analytics')
  })

  test('a test deployment refuses the production dashboard', () => {
    expect(() =>
      resolveDeployPublicEnv([], { APP_BASE_URL: 'https://app.durabull.io' })
    ).toThrow('production')
  })
})
