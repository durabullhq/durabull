import { createConnection, isIP, type LookupFunction, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { connect as connectTls } from 'node:tls'
import { env } from '@durabull/env'
import type { RedisOptions } from 'ioredis'
import AbstractConnector from 'ioredis/built/connectors/AbstractConnector'
import { parseURL } from 'ioredis/built/utils'
import { isInternalAddress, isInternalHostname } from './internal-address'

/** The text is ours, so it is safe to log and to show. */
export class InternalRedisAddressError extends Error {
  readonly problem = 'internal_address'

  constructor() {
    super(
      'Durabull Cloud can only connect to Redis at a public address, and this one is private or internal. Use the public address of your Redis.'
    )
    this.name = 'InternalRedisAddressError'
  }
}

/**
 * Durabull Cloud dials for many customers, so a private address would lead into its own network.
 * A self-hosted or desktop Durabull is often in the same network as its Redis and may use any.
 */
export function refusesInternalRedis(): boolean {
  return env.DURABULL_CLOUD === true && env.DURABULL_ALLOW_INTERNAL_REDIS !== true
}

type ResolveHostname = (hostname: string) => Promise<string[]>

/** The parts of ioredis options that say where to connect. Those from a URL can hold anything. */
type RedisTarget = { host?: unknown; path?: unknown; sentinels?: unknown }

/** All addresses of the target. Fails unless every one of them is public. */
export async function resolvePublicAddresses(
  { host, path, sentinels }: RedisTarget,
  resolveHostname: ResolveHostname
): Promise<string[]> {
  // Without a host, ioredis falls back to localhost.
  if (typeof host !== 'string' || !host || path != null || sentinels != null) {
    throw new InternalRedisAddressError()
  }
  if (isInternalHostname(host)) throw new InternalRedisAddressError()
  const addresses = isIP(host) === 0 ? await resolveHostname(host) : [host]
  if (addresses.some(isInternalAddress)) throw new InternalRedisAddressError()
  return addresses
}

/**
 * Fails when the host does not resolve, or is one that Durabull must not connect to. Reads the URL
 * the way ioredis does, because its query string can name another host or a socket file.
 */
export async function assertRedisTarget(
  connectionUrl: string,
  resolveHostname: ResolveHostname
): Promise<void> {
  const target: RedisTarget & { Connector?: unknown } = parseURL(connectionUrl)
  if (refusesInternalRedis()) {
    // Options in the URL win over those in code, so this one would replace the connector below.
    if (target.Connector !== undefined) throw new InternalRedisAddressError()
    await resolvePublicAddresses(target, resolveHostname)
  } else if (typeof target.host === 'string' && target.host && isIP(target.host) === 0) {
    await resolveHostname(target.host)
  }
}

/**
 * The `Connector` option for ioredis where only some addresses are allowed. ioredis looks a host up
 * again for every connection, and DNS can answer differently each time, so this asks for the
 * addresses before each dial, reconnects included, and dials exactly those. ioredis gets no socket,
 * and so sends no password, before that. Being an option, it survives `duplicate()`.
 */
export function createVerifiedConnector(
  resolveAddresses: (options: RedisTarget) => Promise<string[]>
): NonNullable<RedisOptions['Connector']> {
  class VerifiedConnector extends AbstractConnector {
    constructor(private readonly options: RedisOptions) {
      super(options.disconnectTimeout ?? 2_000)
    }

    async connect(): Promise<Socket> {
      this.connecting = true
      let addresses: string[]
      try {
        addresses = await resolveAddresses(this.options)
      } catch (error) {
        if (error instanceof InternalRedisAddressError) throw error
        // Not a rejection: ioredis retries after a closed stream, for which it reports `firstError`,
        // but gives up after a rejection.
        this.firstError = error instanceof Error ? error : new Error(String(error))
        const closed = new PassThrough().destroy()
        return Object.assign(closed, {
          connecting: false,
          setNoDelay() {},
          setKeepAlive() {},
        }) as unknown as Socket
      }
      if (!this.connecting) throw new Error('Connection is closed.')

      // The host stays the name, which TLS needs for the certificate.
      const { host, port = 6379, family, tls } = this.options
      const target = { host, port, family, lookup: answerWith(addresses) }
      const stream = tls ? connectTls({ ...tls, ...target }) : createConnection(target)
      stream.once('error', (error: Error) => {
        this.firstError = error
      })
      this.stream = stream
      return stream
    }
  }
  return VerifiedConnector as unknown as NonNullable<RedisOptions['Connector']>
}

/** A DNS lookup whose answer is already known. */
function answerWith(addresses: string[]): LookupFunction {
  return (hostname, { all, family }, callback) => {
    const usable = addresses
      .map((address) => ({ address, family: isIP(address) }))
      .filter((candidate) => !family || candidate.family === family)
    const [first] = usable
    if (!first) callback(new Error(`getaddrinfo ENOTFOUND ${hostname}`), '')
    else if (all) callback(null, usable)
    else callback(null, first.address, first.family)
  }
}
