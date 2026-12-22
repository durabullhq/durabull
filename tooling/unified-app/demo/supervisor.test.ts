import { describe, expect, test } from 'bun:test'
import { planDemo, redisConfig } from './supervisor'

const PASSWORD = 'a-long-random-demo-password'
const LOCAL = `redis://default:${PASSWORD}@127.0.0.1:6380/0`
const enabled = (env: Record<string, string>) => ({ DURABULL_DEMO_ENABLED: 'true', ...env })

test('does nothing unless enabled', () => {
  expect(planDemo({ WORKLOAD_REDIS_URL: LOCAL })).toBeNull()
  expect(planDemo({ DURABULL_DEMO_ENABLED: 'false', WORKLOAD_REDIS_URL: LOCAL })).toBeNull()
})

describe('redis', () => {
  test('runs in the container when the URL points there', () => {
    const plan = planDemo(enabled({ DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING: LOCAL }))
    expect(plan?.redis).toEqual({ port: 6380, password: PASSWORD, maxMemoryMb: 64 })
    expect(plan?.workloadUrl).toBe(LOCAL)
    const config = redisConfig(plan?.redis as NonNullable<typeof plan>['redis'] & object)
    expect(config).toContain('bind 127.0.0.1\n')
    expect(config).toContain(`requirepass "${PASSWORD}"\n`)
    expect(config).toContain('maxmemory-policy noeviction\n')
  })

  test('is not started for a server that runs elsewhere', () => {
    const plan = planDemo(enabled({ WORKLOAD_REDIS_URL: 'rediss://u:p@redis.example:6379' }))
    expect(plan?.redis).toBeNull()
    expect(plan?.seedUrl).toBeNull()
  })

  test('two databases of the same server are fine', () => {
    const plan = planDemo(
      enabled({
        WORKLOAD_REDIS_URL: LOCAL.replace('/0', '/1'),
        DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING: LOCAL,
      })
    )
    expect(plan?.redis?.port).toBe(6380)
  })

  // Members can add connections to any host, so 127.0.0.1 must not be open to them.
  test.each([
    ['no password', 'redis://127.0.0.1:6380'],
    ['a short password', 'redis://default:short@localhost:6380'],
    ['a password that breaks the configuration', `redis://:${PASSWORD}%22%0Aport@127.0.0.1`],
  ])('is refused with %s', (_, url) => {
    expect(() => planDemo(enabled({ WORKLOAD_REDIS_URL: url }))).toThrow('password')
  })

  test('mistakes are explained without printing the URL', () => {
    const secret = 'not a url with-a-secret'
    let message = ''
    try {
      planDemo(enabled({ WORKLOAD_REDIS_URL: secret }))
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('WORKLOAD_REDIS_URL')
    expect(message).not.toContain('with-a-secret')
    expect(() => planDemo(enabled({}))).toThrow('WORKLOAD_REDIS_URL')
    expect(() =>
      planDemo(
        enabled({
          WORKLOAD_REDIS_URL: LOCAL,
          DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING: LOCAL.replace('6380', '6381'),
        })
      )
    ).toThrow('same port')
  })
})

test('children never see product secrets', () => {
  const plan = planDemo(
    enabled({
      WORKLOAD_REDIS_URL: LOCAL,
      WORKLOAD_LOG_LEVEL: 'error',
      PATH: '/usr/bin',
      DATABASE_URL: 'postgres://secret',
      BETTER_AUTH_SECRET: 'secret',
      STRIPE_SECRET_KEY: 'secret',
    })
  )
  expect(plan?.childEnv).toEqual({
    NODE_ENV: 'production',
    PATH: '/usr/bin',
    WORKLOAD_LOG_LEVEL: 'error',
    WORKLOAD_REDIS_URL: LOCAL,
  })
})
