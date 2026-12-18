import { describe, expect, test } from 'bun:test'
import {
  collectContainerEnv,
  isContainerFenced,
  resolveDeployPublicEnv,
  sanitizeForwardRequest,
  shouldKeepContainerAwake,
} from './env-allowlist'

describe('Cloudflare container lifecycle helpers', () => {
  test('forwards only allowlisted string env vars and defaults safety flags', () => {
    const collected = collectContainerEnv({
      DATABASE_URL: 'postgres://user:pass@db.example:5432/durabull',
      BETTER_AUTH_SECRET: 'secret-value',
      DURABULL_APP: { idFromName: () => ({}) },
      UNKNOWN_INTERNAL_BINDING: 'must-not-forward',
      EMPTY_VALUE: '',
    })

    expect(collected).toEqual({
      DATABASE_URL: 'postgres://user:pass@db.example:5432/durabull',
      BETTER_AUTH_SECRET: 'secret-value',
      DURABULL_REQUIRE_DATABASE: '1',
      TRUST_PROXY: 'true',
    })
  })

  test('respects explicit TRUST_PROXY and DURABULL_REQUIRE_DATABASE overrides', () => {
    const collected = collectContainerEnv({
      TRUST_PROXY: 'false',
      DURABULL_REQUIRE_DATABASE: '1',
      DURABULL_WEB_RUNTIME: 'spa',
    })

    expect(collected.TRUST_PROXY).toBe('false')
    expect(collected.DURABULL_WEB_RUNTIME).toBe('spa')
  })

  test('keeps container awake by default and allows sleep in standby or fenced rollback', () => {
    expect(shouldKeepContainerAwake({})).toBe(true)
    expect(shouldKeepContainerAwake({ DURABULL_BACKGROUND_ENABLED: 'true' })).toBe(true)
    expect(shouldKeepContainerAwake({ DURABULL_BACKGROUND_ENABLED: 'false' })).toBe(false)
    expect(shouldKeepContainerAwake({ DURABULL_BACKGROUND_ENABLED: '0' })).toBe(false)
    expect(shouldKeepContainerAwake({ DURABULL_BACKGROUND_ENABLED: 'n' })).toBe(false)
    expect(shouldKeepContainerAwake({ DURABULL_CONTAINER_FENCED: 'true' })).toBe(false)
    expect(isContainerFenced({ DURABULL_CONTAINER_FENCED: 'true' })).toBe(true)
    expect(isContainerFenced({})).toBe(false)
  })

  test('strips cf-container-target-port at Worker ingress without mutating auth or body', async () => {
    const original = new Request('https://app-beta.durabull.io/api/billing/webhook', {
      method: 'POST',
      headers: {
        'cf-container-target-port': '9999',
        authorization: 'Bearer test-token',
        cookie: 'session=abc',
      },
      body: '{"raw": true}',
    })
    const sanitized = sanitizeForwardRequest(original)
    expect(sanitized.headers.has('cf-container-target-port')).toBe(false)
    expect(sanitized.headers.get('authorization')).toBe('Bearer test-token')
    expect(sanitized.headers.get('cookie')).toBe('session=abc')
    expect(await sanitized.text()).toBe('{"raw": true}')

    const clean = new Request('https://app-beta.durabull.io/api/health')
    expect(sanitizeForwardRequest(clean)).toBe(clean)
  })

  test('resolves Beta public URLs by default and production URLs only for --env production', () => {
    expect(resolveDeployPublicEnv([])).toEqual({
      target: 'beta',
      env: {
        NEXT_PUBLIC_SITE_URL: 'https://beta.durabull.io',
        NEXT_PUBLIC_WEB_APP_URL: 'https://app-beta.durabull.io',
      },
    })
    expect(resolveDeployPublicEnv(['--env', 'production'])).toEqual({
      target: 'production',
      env: {
        NEXT_PUBLIC_SITE_URL: 'https://durabull.io',
        NEXT_PUBLIC_WEB_APP_URL: 'https://app.durabull.io',
      },
    })
    expect(resolveDeployPublicEnv(['--env=production'])).toEqual({
      target: 'production',
      env: {
        NEXT_PUBLIC_SITE_URL: 'https://durabull.io',
        NEXT_PUBLIC_WEB_APP_URL: 'https://app.durabull.io',
      },
    })
    expect(() =>
      resolveDeployPublicEnv([], { NEXT_PUBLIC_WEB_APP_URL: 'https://app.durabull.io' })
    ).toThrow('Refusing to build Beta deployment with production URLs')
  })
})
