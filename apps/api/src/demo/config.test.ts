import { describe, expect, it } from 'bun:test'
import type { env } from '@durabull/env'
import { readDemoConfig } from './config'

const read = (settings: Partial<typeof env>) =>
  readDemoConfig({ APP_BASE_URL: 'https://app.example.com', ...settings } as typeof env)

describe('readDemoConfig', () => {
  it('is off unless a hostname is set', () => {
    expect(read({})).toBeNull()
    expect(read({ DURABULL_DEMO_HOST: '' })).toBeNull()
  })

  it('uses HTTPS everywhere but on this computer', () => {
    expect(read({ DURABULL_DEMO_HOST: 'demo.example.com' })).toMatchObject({
      hostname: 'demo.example.com',
      origin: 'https://demo.example.com',
      accounts: 10,
      memoryLimitBytes: null,
    })
    expect(read({ DURABULL_DEMO_HOST: 'demo.localhost:3000' })).toMatchObject({
      hostname: 'demo.localhost',
      origin: 'http://demo.localhost:3000',
    })
  })

  it('refuses to start with settings that would not keep customers and visitors apart', () => {
    expect(() => read({ DURABULL_DEMO_HOST: 'app.example.com' })).toThrow('has to differ')
    expect(() => read({ DURABULL_DEMO_HOST: 'APP.example.com' })).toThrow('has to differ')
    expect(() => read({ DURABULL_DEMO_HOST: 'https://demo.example.com' })).toThrow('hostname')
    expect(() => read({ DURABULL_DEMO_HOST: 'demo.example.com/x' })).toThrow('hostname')
    expect(() =>
      read({ DURABULL_DEMO_HOST: 'demo.example.com', DURABULL_DEMO_ACCOUNTS: 500 })
    ).toThrow('between 1 and 20')
  })
})
