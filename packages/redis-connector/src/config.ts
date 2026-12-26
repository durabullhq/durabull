import { readFileSync } from 'node:fs'
import { parseConnectorToken } from './protocol'

export const DEFAULT_DURABULL_URL = 'https://app.durabull.io'

export interface RedisTarget {
  host: string
  port: number
  tls: boolean
  username?: string
  password?: string
  database: number
  ca?: string
  rejectUnauthorized: boolean
}

export interface ConnectorConfig {
  durabullUrl: URL
  token: string
  redis: RedisTarget
  /** HTTP proxy for the connection to Durabull. */
  proxy?: URL
  debug: boolean
}

/** Its message is safe to print: it names variables, never their values. */
export class ConfigError extends Error {}

type Env = Record<string, string | undefined>

/** `NAME`, or the contents of the file that `NAME_FILE` points to (Docker and Kubernetes secrets). */
function read(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`]?.trim()
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim() || undefined
    } catch {
      throw new ConfigError(`${name}_FILE names a file that cannot be read.`)
    }
  }
  return env[name]?.trim() || undefined
}

function readBoolean(env: Env, name: string): boolean {
  return /^(1|true|yes|on)$/i.test(read(env, name) ?? '')
}

function parseUrl(value: string, name: string): URL {
  try {
    return new URL(value)
  } catch {
    throw new ConfigError(`${name} is not a valid URL.`)
  }
}

export function isLoopback(hostname: string): boolean {
  return /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(hostname)
}

function decode(value: string, name: string): string | undefined {
  try {
    return decodeURIComponent(value) || undefined
  } catch {
    throw new ConfigError(`${name} contains a "%" that is not part of an escape sequence.`)
  }
}

export function parseRedisUrl(
  value: string,
  tls: { ca?: string; insecure?: boolean } = {}
): RedisTarget {
  const url = parseUrl(value, 'REDIS_URL')
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new ConfigError('REDIS_URL has to start with redis:// or rediss://.')
  }
  if (!url.hostname) throw new ConfigError('REDIS_URL has no host.')
  const path = url.pathname.replace(/^\//, '')
  if (path && !/^\d{1,5}$/.test(path)) {
    throw new ConfigError('The path of REDIS_URL has to be a database number, such as /0.')
  }
  // Ignoring either would log in as the default user, who may do everything.
  if (url.username && !url.password) {
    throw new ConfigError(
      'REDIS_URL has a user name but no password. Write redis://user:password@host, or redis://host to use the default user.'
    )
  }
  if (url.search) {
    throw new ConfigError(
      'REDIS_URL has options after "?", which the connector does not read. Write user name and password before the host.'
    )
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port ? Number(url.port) : 6379,
    tls: url.protocol === 'rediss:',
    username: decode(url.username, 'REDIS_URL'),
    password: decode(url.password, 'REDIS_URL'),
    database: Number(path || 0),
    ca: tls.ca,
    rejectUnauthorized: !tls.insecure,
  }
}

export function loadConfig(env: Env): ConnectorConfig {
  const token = read(env, 'DURABULL_CONNECTOR_TOKEN')
  if (!token) {
    throw new ConfigError(
      'DURABULL_CONNECTOR_TOKEN is missing. Create one in Durabull under Settings → Connections.'
    )
  }
  if (!parseConnectorToken(token)) {
    throw new ConfigError('DURABULL_CONNECTOR_TOKEN is not a connector token. Copy it again.')
  }

  const redisUrl = read(env, 'REDIS_URL')
  if (!redisUrl) throw new ConfigError('REDIS_URL is missing, such as redis://redis:6379.')

  const durabullUrl = parseUrl(read(env, 'DURABULL_URL') ?? DEFAULT_DURABULL_URL, 'DURABULL_URL')
  if (durabullUrl.protocol === 'wss:') durabullUrl.protocol = 'https:'
  if (durabullUrl.protocol === 'ws:') durabullUrl.protocol = 'http:'
  if (durabullUrl.protocol !== 'https:' && durabullUrl.protocol !== 'http:') {
    throw new ConfigError('DURABULL_URL has to start with https://.')
  }
  if (
    durabullUrl.protocol === 'http:' &&
    !isLoopback(durabullUrl.hostname) &&
    !readBoolean(env, 'DURABULL_CONNECTOR_ALLOW_INSECURE')
  ) {
    throw new ConfigError(
      'DURABULL_URL uses http://, which would send the token and your Redis data unencrypted. Use https://, or set DURABULL_CONNECTOR_ALLOW_INSECURE=true on a network you trust.'
    )
  }

  const proxyValue = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim()
  const proxy =
    proxyValue && durabullUrl.protocol === 'https:' && !bypassesProxy(env, durabullUrl.hostname)
      ? parseUrl(proxyValue, 'HTTPS_PROXY')
      : undefined
  if (proxy && proxy.protocol !== 'http:') {
    throw new ConfigError('HTTPS_PROXY has to start with http://.')
  }

  return {
    durabullUrl,
    token,
    redis: parseRedisUrl(redisUrl, {
      ca: read(env, 'REDIS_TLS_CA'),
      insecure: readBoolean(env, 'REDIS_TLS_INSECURE'),
    }),
    proxy,
    debug: readBoolean(env, 'DURABULL_CONNECTOR_DEBUG'),
  }
}

function bypassesProxy(env: Env, hostname: string): boolean {
  const entries = (env.NO_PROXY ?? env.no_proxy ?? '').split(',').map((entry) => entry.trim())
  return entries.some(
    (entry) =>
      entry === '*' ||
      (entry !== '' &&
        (hostname === entry.replace(/^\./, '') ||
          hostname.endsWith(`.${entry.replace(/^\./, '')}`)))
  )
}
