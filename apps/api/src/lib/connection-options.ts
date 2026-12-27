import type { Context } from 'hono'
import type { RedisOptions } from 'ioredis'

export type RedisConnectionOptions = {
  allowSelfSignedCerts?: boolean
  /**
   * For alert checks. Replies on one client arrive in order, so through a connector a page that waits for
   * its turn would hold them up. There they get a client of their own.
   */
  background?: boolean
}

export function getConnectionRedisOptions(c: Context): RedisConnectionOptions {
  return toRedisConnectionOptions(c.get('connectionAllowSelfSignedCerts'))
}

export function buildIoRedisConnectionOptions(
  options?: RedisConnectionOptions
): Pick<RedisOptions, 'tls'> {
  if (!options?.allowSelfSignedCerts) {
    return {}
  }

  return {
    tls: {
      rejectUnauthorized: false,
    },
  }
}

export function toRedisConnectionOptions(
  allowSelfSignedCerts?: boolean | null
): RedisConnectionOptions {
  return {
    allowSelfSignedCerts: allowSelfSignedCerts ?? false,
  }
}
