import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { env } from '@durabull/env'
import type { Redis } from 'ioredis'
import { isInternalAddress } from './internal-address'
import { assertRedisTarget, hasForbiddenPeer, InternalRedisAddressError } from './redis-target'

const mutableEnv = env as { DURABULL_CLOUD?: boolean; DURABULL_ALLOW_INTERNAL_REDIS?: boolean }
const originalCloud = mutableEnv.DURABULL_CLOUD
const originalAllow = mutableEnv.DURABULL_ALLOW_INTERNAL_REDIS

const PUBLIC = ['8.8.8.8', '2606:4700::1111']
const INTERNAL_URLS = [
  'redis://127.0.0.1:6379',
  'redis://:secret@10.0.0.5:6379/2',
  'rediss://192.168.1.4',
  'redis://169.254.169.254',
  'redis://[::1]:6379',
  'redis://[::ffff:10.0.0.5]:6379',
  'redis://[fd00::5]:6379',
  'redis://localhost:6379',
  'redis://LOCALHOST.:6379',
  'redis://db.localhost',
  // ioredis reads options from the query string and falls back to localhost.
  'redis://',
  'redis:///0',
  'redis://?host=10.0.0.5',
  'redis://redis.example.com?path=/var/run/redis.sock',
  'redis://redis.example.com?sentinels=10.0.0.5',
]

describe('isInternalAddress', () => {
  it('knows private, local and reserved addresses in every spelling', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '127.0.0.53',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.2.1',
      '192.168.0.1',
      '198.19.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a00:1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'febf::1',
      'ff02::1',
      'redis.example.com',
    ]) {
      expect([address, isInternalAddress(address)]).toEqual([address, true])
    }
  })

  it('leaves public addresses alone', () => {
    for (const address of [
      '8.8.8.8',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.0.1',
      '172.32.0.1',
      '192.167.1.1',
      '198.20.0.1',
      '223.255.255.255',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
      '2606:4700::1111',
    ]) {
      expect([address, isInternalAddress(address)]).toEqual([address, false])
    }
  })
})

describe('assertRedisTarget', () => {
  const resolved: string[] = []
  const resolveTo = (addresses: string[]) => async (hostname: string) => {
    resolved.push(hostname)
    return addresses
  }

  beforeEach(() => {
    resolved.length = 0
    mutableEnv.DURABULL_CLOUD = true
    mutableEnv.DURABULL_ALLOW_INTERNAL_REDIS = undefined
  })

  afterEach(() => {
    mutableEnv.DURABULL_CLOUD = originalCloud
    mutableEnv.DURABULL_ALLOW_INTERNAL_REDIS = originalAllow
  })

  it('refuses internal addresses in Cloud', async () => {
    for (const url of INTERNAL_URLS) {
      const error = await assertRedisTarget(url, resolveTo(PUBLIC)).catch((reason) => reason)
      expect([url, error instanceof InternalRedisAddressError]).toEqual([url, true])
    }
  })

  it('refuses a public name when any of its addresses is internal', async () => {
    const url = 'rediss://default:secret@redis.example.com:6380/1?family=0'
    await expect(assertRedisTarget(url, resolveTo([...PUBLIC, '10.0.0.5']))).rejects.toThrow(
      'private or internal'
    )
    // Other spellings of an IPv4 address are names to everyone but the resolver.
    await expect(assertRedisTarget('redis://2130706433', resolveTo(['127.0.0.1']))).rejects.toThrow(
      'private or internal'
    )
    expect(resolved).toEqual(['redis.example.com', '2130706433'])
  })

  it('accepts public addresses in Cloud', async () => {
    await assertRedisTarget('rediss://default:secret@redis.example.com:6380/1', resolveTo(PUBLIC))
    await assertRedisTarget('redis://8.8.8.8:6379', resolveTo([]))
    await assertRedisTarget('redis://[2606:4700::1111]:6379', resolveTo([]))
    expect(resolved).toEqual(['redis.example.com'])
  })

  it('accepts every address elsewhere, and in Cloud when that is allowed', async () => {
    for (const settings of [
      { DURABULL_CLOUD: undefined },
      { DURABULL_CLOUD: false },
      { DURABULL_CLOUD: true, DURABULL_ALLOW_INTERNAL_REDIS: true },
    ]) {
      Object.assign(mutableEnv, settings)
      for (const url of INTERNAL_URLS) await assertRedisTarget(url, resolveTo(['10.0.0.5']))
    }
  })

  it('passes on that a name does not resolve', async () => {
    const fail = async () => {
      throw new Error('getaddrinfo ENOTFOUND gone.example.com')
    }
    await expect(assertRedisTarget('redis://gone.example.com', fail)).rejects.toThrow('ENOTFOUND')
  })

  it('recognizes a client that ended up at an internal address', () => {
    const connectedTo = (remoteAddress?: string) => ({ stream: { remoteAddress } }) as Redis
    expect(hasForbiddenPeer(connectedTo('127.0.0.1'))).toBe(true)
    expect(hasForbiddenPeer(connectedTo('::ffff:10.0.0.5'))).toBe(true)
    expect(hasForbiddenPeer(connectedTo('8.8.8.8'))).toBe(false)
    expect(hasForbiddenPeer(connectedTo(undefined))).toBe(false)
    mutableEnv.DURABULL_CLOUD = false
    expect(hasForbiddenPeer(connectedTo('127.0.0.1'))).toBe(false)
  })
})
