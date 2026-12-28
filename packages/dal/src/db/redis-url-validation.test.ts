import { afterEach, describe, expect, it } from 'bun:test'
import { env } from '@durabull/env'
import { demoRedisUrl } from '@durabull/utils/demo-account'
import { validateRedisUrl, validateRedisUrlForEnvironment } from './redis-url-validation'

describe('redis-url-validation', () => {
  it('accepts internal/private redis hosts when protocol is valid', () => {
    expect(validateRedisUrl('redis://redis.railway.internal:6379').valid).toBe(true)
    expect(validateRedisUrl('redis://10.42.0.12:6379').valid).toBe(true)
    expect(validateRedisUrl('redis://localhost:6379').valid).toBe(true)
  })

  it('rejects unsupported protocols', () => {
    const result = validateRedisUrl('http://example.com')
    expect(result.valid).toBe(false)
    expect(result.error).toContain('Invalid protocol')
  })

  it('keeps environment-aware validation behavior aligned', () => {
    expect(validateRedisUrlForEnvironment('redis://service.internal:6379').valid).toBe(true)
  })

  it('keeps the addresses of demo accounts for the server itself', () => {
    for (const url of [
      demoRedisUrl('a1'),
      demoRedisUrl('a1').toUpperCase().replace('REDIS', 'redis'),
    ]) {
      expect(validateRedisUrlForEnvironment(url)).toMatchObject({
        valid: false,
        error: 'This address is reserved for demo accounts.',
      })
    }
  })

  describe('an address that names a socket of this machine', () => {
    const settings = env as unknown as Record<string, unknown>
    const original = { cloud: settings.DURABULL_CLOUD, demo: settings.DURABULL_DEMO_HOST }
    const socket = 'redis://localhost/0?path=/tmp/kv.sock'

    afterEach(() => {
      settings.DURABULL_CLOUD = original.cloud
      settings.DURABULL_DEMO_HOST = original.demo
    })

    it.each([
      { DURABULL_CLOUD: true },
      { DURABULL_DEMO_HOST: 'demo.example.com' },
    ])('is refused where other people add connections: %j', (setting) => {
      Object.assign(settings, setting)
      expect(validateRedisUrl(socket).valid).toBe(false)
      expect(validateRedisUrlForEnvironment(socket).valid).toBe(false)
      // Without the two slashes, ioredis takes all of it as a path.
      expect(validateRedisUrl('redis:/tmp/kv.sock').valid).toBe(false)
      expect(validateRedisUrlForEnvironment('redis:/tmp/kv.sock').valid).toBe(false)
      expect(validateRedisUrlForEnvironment('redis://localhost/0?family=6').valid).toBe(true)
      expect(validateRedisUrlForEnvironment(' REDISS://localhost:6380').valid).toBe(true)
    })

    it('still works for people who run Durabull themselves', () => {
      settings.DURABULL_CLOUD = undefined
      settings.DURABULL_DEMO_HOST = undefined
      expect(validateRedisUrlForEnvironment(socket).valid).toBe(true)
    })
  })
})
