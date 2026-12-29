import { env } from '@durabull/env'
import { isConnectorRedisUrl } from '@durabull/utils/connector-url'
import { isDemoRedisUrl } from '@durabull/utils/demo-account'
import { allowsLocalSockets } from '@durabull/utils/local-sockets'

/**
 * Shared Redis URL validation.
 * This validator is used for both API-submitted URLs and env-driven URLs.
 */

export interface RedisUrlValidationResult {
  valid: boolean
  error?: string
  hostname?: string
  port?: number
}

/**
 * ioredis reads its options from the query string too, and `path` there names a socket. So does an
 * address without the two slashes, such as `redis:/tmp/redis.sock`. The code that connects checks
 * again what ioredis made of the address, because it parses it differently.
 */
function namesForbiddenSocket(url: string, parsed: URL): boolean {
  const isSocket = parsed.searchParams.has('path') || !/^\s*rediss?:\/\//i.test(url)
  return isSocket && !allowsLocalSockets(env)
}

const LOCAL_SOCKET_ERROR = 'Unix sockets are not supported. Use a redis:// or rediss:// address.'

/**
 * Strict production-safe Redis URL validation.
 */
export function validateRedisUrl(url: string): RedisUrlValidationResult {
  try {
    const parsed = new URL(url)

    if (!['redis:', 'rediss:'].includes(parsed.protocol)) {
      return {
        valid: false,
        error: `Invalid protocol "${parsed.protocol}". Only redis:// and rediss:// are allowed.`,
      }
    }

    if (namesForbiddenSocket(url, parsed)) return { valid: false, error: LOCAL_SOCKET_ERROR }

    const port = parsed.port ? parseInt(parsed.port, 10) : 6379
    if (port < 1 || port > 65535) {
      return {
        valid: false,
        error: 'Invalid port number.',
      }
    }

    return {
      valid: true,
      hostname: parsed.hostname,
      port,
    }
  } catch {
    return {
      valid: false,
      error: 'Invalid URL format.',
    }
  }
}

/**
 * The URL alone may name any host, including private/internal addresses: a self-hosted Durabull is
 * often in the same network as its Redis. Durabull Cloud refuses those where it knows what a host
 * resolves to, see `redis-target.ts` in the API.
 */
export function allowsInternalConnections(): boolean {
  return true
}

/**
 * Environment-aware validation:
 * - all environments: protocol + URL format validation
 */
export function validateRedisUrlForEnvironment(url: string): RedisUrlValidationResult {
  // Reserved for connections that go through the private-network connector.
  if (isConnectorRedisUrl(url.trim())) {
    return { valid: false, error: 'This address is reserved. Create a private connection instead.' }
  }
  if (isDemoRedisUrl(url)) {
    return { valid: false, error: 'This address is reserved for demo accounts.' }
  }
  if (allowsInternalConnections()) {
    try {
      const parsed = new URL(url)
      if (!['redis:', 'rediss:'].includes(parsed.protocol)) {
        return {
          valid: false,
          error: `Invalid protocol "${parsed.protocol}". Only redis:// and rediss:// are allowed.`,
        }
      }
      if (namesForbiddenSocket(url, parsed)) return { valid: false, error: LOCAL_SOCKET_ERROR }
      return {
        valid: true,
        hostname: parsed.hostname,
        port: parsed.port ? parseInt(parsed.port, 10) : 6379,
      }
    } catch {
      return {
        valid: false,
        error: 'Invalid URL format.',
      }
    }
  }

  return validateRedisUrl(url)
}
