import { isDemoAccountId, isDemoRedisUrl } from '@durabull/utils/demo-account'
import { HTTPException } from 'hono/http-exception'
import type { RedisOptions } from 'ioredis'

/**
 * What the rest of the API knows about demo accounts (docs/adr/0004). It is loaded in every
 * installation and stays empty where `DURABULL_DEMO_HOST` is not set.
 */
export interface DemoDirectory {
  /** Hostname on which demo accounts are used, and nothing else. */
  readonly hostname: string
  /** How to reach the store behind the address of a demo connection; null once the visit is over. */
  redisOptions(connectionUrl: string): RedisOptions | null
  /** Connections of the visits this process serves. */
  connectionIds(): string[]
  /** All queues a demo account has. */
  readonly queueNames: readonly string[]
}

let directory: DemoDirectory | null = null

export function setDemoDirectory(next: DemoDirectory | null): void {
  directory = next
}

export function isDemoHostname(hostname: string): boolean {
  return directory !== null && hostname.toLowerCase() === directory.hostname
}

export function demoHostname(): string | null {
  return directory?.hostname ?? null
}

/** The connections whose store is in this process. During a deployment there are others. */
export function servedDemoConnectionIds(): string[] {
  return directory?.connectionIds() ?? []
}

/** Options for the store of a demo connection. Throws for a visit that is over. */
export function demoRedisOptions(connectionUrl: string): RedisOptions {
  const options = isDemoRedisUrl(connectionUrl) ? directory?.redisOptions(connectionUrl) : null
  if (!options) throw new Error('This demo account is no longer in use.')
  return options
}

/**
 * BullMQ creates a queue as soon as somebody asks for it by name, and the server then keeps an
 * object for it. A stranger must not be able to do that with one made-up name after the other.
 */
export function assertDemoQueue(connectionUrl: string, queueName: string): void {
  if (!isDemoRedisUrl(connectionUrl) || directory?.queueNames.includes(queueName)) return
  const message = 'The demo has no such queue.'
  throw new HTTPException(404, {
    message,
    res: Response.json({ error: message, code: 'demo_restricted', message }, { status: 404 }),
  })
}

/**
 * Demo accounts exist only on the demo hostname, and nothing else does. Every way to identify a
 * caller has to pass this, so a demo credential is worthless elsewhere and a customer's is
 * worthless there.
 */
export function belongsOnHost(accountId: string | null | undefined, hostname: string): boolean {
  return isDemoAccountId(accountId) === isDemoHostname(hostname)
}
