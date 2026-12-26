import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, loadConfig, parseRedisUrl } from './config'

const TOKEN = `dbrc_01890a5d-ac96-774b-bcce-b302099a8057_${'a'.repeat(43)}`
const base = { DURABULL_CONNECTOR_TOKEN: TOKEN, REDIS_URL: 'redis://redis:6379' }

function problem(env: Record<string, string>): string {
  try {
    loadConfig(env)
  } catch (error) {
    if (error instanceof ConfigError) return error.message
    throw error
  }
  return 'accepted'
}

describe('configuration', () => {
  test('needs only a token and an address', () => {
    const config = loadConfig(base)
    expect(config.durabullUrl.href).toBe('https://app.durabull.io/')
    expect(config.redis).toMatchObject({ host: 'redis', port: 6379, tls: false, database: 0 })
    expect(config.redis.rejectUnauthorized).toBe(true)
  })

  test('reads secrets from files', () => {
    const directory = mkdtempSync(join(tmpdir(), 'durabull-connector-'))
    try {
      writeFileSync(join(directory, 'token'), `${TOKEN}\n`)
      writeFileSync(join(directory, 'redis'), 'rediss://user:p%40ss@[::1]:7000/3\n')
      const config = loadConfig({
        DURABULL_CONNECTOR_TOKEN_FILE: join(directory, 'token'),
        REDIS_URL_FILE: join(directory, 'redis'),
      })
      expect(config.token).toBe(TOKEN)
      expect(config.redis).toMatchObject({
        host: '::1',
        port: 7000,
        tls: true,
        username: 'user',
        password: 'p@ss',
        database: 3,
      })
    } finally {
      rmSync(directory, { recursive: true })
    }
    expect(problem({ ...base, REDIS_URL_FILE: '/does/not/exist' })).toContain('REDIS_URL_FILE')
  })

  test('says what is wrong without repeating any value', () => {
    expect(problem({ REDIS_URL: base.REDIS_URL })).toContain('DURABULL_CONNECTOR_TOKEN is missing')
    expect(problem({ ...base, DURABULL_CONNECTOR_TOKEN: 'sekret' })).not.toContain('sekret')
    for (const url of ['sekret', 'http://sekret', 'redis://u:sekret@h/x', 'redis://u:sekret%@h']) {
      const message = problem({ ...base, REDIS_URL: url })
      expect(message).toContain('REDIS_URL')
      expect(message).not.toContain('sekret')
    }
  })

  test('does not fall back to the default user when half of a login is missing', () => {
    const login = (url: string) => problem({ ...base, REDIS_URL: url })
    expect(login('redis://viewer@redis')).toContain('user name but no password')
    expect(login('redis://viewer:@redis')).toContain('user name but no password')
    expect(login('redis://redis?username=viewer&password=sekret')).toContain('options after "?"')
    expect(login('redis://redis?password=sekret')).not.toContain('sekret')
    expect(parseRedisUrl('redis://:pw@redis')).toMatchObject({ password: 'pw' })
  })

  test('refuses to send the token unencrypted, except to this machine', () => {
    expect(problem({ ...base, DURABULL_URL: 'http://durabull.internal' })).toContain('https://')
    expect(problem({ ...base, DURABULL_URL: 'http://localhost:3001' })).toBe('accepted')
    expect(problem({ ...base, DURABULL_URL: 'http://localhost.evil.example' })).toContain('https')
    expect(
      problem({
        ...base,
        DURABULL_URL: 'http://durabull.internal',
        DURABULL_CONNECTOR_ALLOW_INSECURE: 'true',
      })
    ).toBe('accepted')
  })

  test('uses an HTTP proxy unless the address is excluded', () => {
    const proxied = { ...base, HTTPS_PROXY: 'http://proxy:3128' }
    expect(loadConfig(proxied).proxy?.host).toBe('proxy:3128')
    expect(loadConfig({ ...proxied, NO_PROXY: 'x.test, .durabull.io' }).proxy).toBeUndefined()
    expect(loadConfig({ ...proxied, NO_PROXY: 'bull.io' }).proxy).toBeDefined()
  })

  test('a private certificate authority does not turn checking off', () => {
    expect(parseRedisUrl('rediss://h', { ca: 'PEM' })).toMatchObject({
      ca: 'PEM',
      rejectUnauthorized: true,
    })
  })
})
