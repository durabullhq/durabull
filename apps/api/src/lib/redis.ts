import { lookup } from 'node:dns/promises'
import { env } from '@durabull/env'
import { isConnectorRedisUrl } from '@durabull/utils/connector-url'
import { isDemoRedisUrl } from '@durabull/utils/demo-account'
import { allowsLocalSockets } from '@durabull/utils/local-sockets'
import { Queue } from 'bullmq'
import { Redis, type RedisOptions } from 'ioredis'
import { connectorHub } from '../connector/hub'
import { createIoRedisConnector } from '../connector/ioredis-connector'
import { StreamAbortError } from '../connector/resp-scanner'
import { ConnectorError, type ConnectorProblem } from '../connector/tunnel-stream'
import { assertDemoQueue, demoRedisOptions } from '../demo/registry'
import { buildIoRedisConnectionOptions, type RedisConnectionOptions } from './connection-options'
import { OutageLog } from './outage-log'
import { QueueNotFoundError } from './queue-not-found'
import { listQueueWorkers } from './queue-workers'
import {
  assertRedisTarget,
  createVerifiedConnector,
  InternalRedisAddressError,
  refusesInternalRedis,
  resolvePublicAddresses,
} from './redis-target'

export type { RedisConnectionOptions } from './connection-options'

export interface RedisClientLifecycle {
  /** Set to false for bounded, caller-owned clients such as background INFO probes. */
  cache?: boolean
}

/** A cause whose text may be shown to people. */
type KnownRedisProblem = ConnectorError | InternalRedisAddressError

export class RedisUnavailableError extends Error {
  readonly code = 'REDIS_UNAVAILABLE'
  readonly connectionId: string
  readonly connectionName?: string
  /** Set for connections through the private-network connector, and for a refused address. */
  readonly problem?: ConnectorProblem | InternalRedisAddressError['problem']
  /** What to tell people about `problem`. */
  readonly publicMessage?: string

  constructor(
    connectionId: string,
    message: string,
    connectionName?: string,
    cause?: KnownRedisProblem
  ) {
    super(message)
    this.problem = cause?.problem
    this.publicMessage = cause?.message
    this.name = 'RedisUnavailableError'
    this.connectionId = connectionId
    this.connectionName = connectionName
  }
}

interface CachedRedis {
  redis: Redis
  connectionId: string
  /** Names the connection in the log. */
  label: string
  lastUsedAt: number
}

interface CachedQueue {
  queue: Queue
  /** Key of the shared client this queue sends its commands through. */
  connectionKey: string
  lastUsedAt: number
}

// Cache for Redis connections keyed by connection ID and URL. Each client also carries every
// queue of its connection, so a tenant costs one socket no matter how many queues it has.
const redisConnections = new Map<string, CachedRedis>()
// Cache in-flight connection attempts to prevent creating duplicate clients concurrently
const redisConnectionPromises = new Map<string, Promise<Redis>>()
// Cache recent failures so unreachable connections back off instead of opening a socket on
// every request or monitor tick. Bun retains memory for every failed connect, so repeated
// attempts against dead hosts grow the heap until the process runs out of memory.
const recentRedisConnectionFailures = new Map<
  string,
  {
    message: string
    permanent: boolean
    consecutive: number
    retryAt: number
    cause?: KnownRedisProblem
  }
>()
// The most specific error each client reported (permanent errors win over later generic ones);
// connect() itself only rejects with "Connection is closed"
const redisErrorCauses = new WeakMap<Redis, string>()
// The same, for problems that people may be told about
const knownProblems = new WeakMap<Redis, KnownRedisProblem>()
// The alert monitor tries every connection each minute, so a Redis that is gone for good would
// fill the log. Every failure to connect is reported here, and callers need no line of their own.
const redisOutages = new OutageLog('Redis')
// Queues that cannot start although their client can connect
const queueOutages = new OutageLog('Queues')
// Cache for queues keyed by connection ID, connection URL, prefix, and queue name
const queues = new Map<string, CachedQueue>()
let lastSweepAt = 0

const REDIS_RECONNECT_BASE_DELAY_MS = 200
const REDIS_RECONNECT_MAX_DELAY_MS = 2000
const REDIS_MAX_RECONNECT_ATTEMPTS = 3
const REDIS_FAILURE_COOLDOWN_MS = 30_000
const REDIS_FAILURE_BACKOFF_BASE_MS = 5_000
const REDIS_FAILURE_BACKOFF_MAX_MS = 5 * 60_000
// Matches ioredis's default connectTimeout, which used to bound the lookup it performs itself
const REDIS_DNS_TIMEOUT_MS = 10_000
// TCP and TLS are bounded by ioredis's 10s connectTimeout; this also covers a host that accepts
// the connection but never answers, which would otherwise hold every caller forever
const REDIS_READY_TIMEOUT_MS = 20_000
const REDIS_QUIT_TIMEOUT_MS = 10_000
const REDIS_FAILURE_RETENTION_MS = 60 * 60_000
const REDIS_SWEEP_INTERVAL_MS = 60_000
// Longer than any request or poll keeps using a client it was handed
const REDIS_IDLE_MS = 30 * 60_000
// A queue is cheap to build again on its client, but costs 35 to 105 KB for as long as it is cached
const QUEUE_IDLE_MS = 5 * 60_000
const DEFAULT_QUEUE_SCAN_COUNT = 1000

function extractQueueNameFromMetaKey(key: string): string | null {
  // BullMQ meta keys end with ":meta". Queue names cannot contain ":".
  // This means the queue name is always the segment just before "meta",
  // even when prefixes are namespaced (for example "bull:prod-east:<queue>:meta").
  const parts = key.split(':')
  if (parts.length < 3) return null
  if (parts[parts.length - 1] !== 'meta') return null

  const queueName = parts[parts.length - 2]
  if (!queueName) return null
  return queueName
}

function normalizeRedisErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  // A host with several addresses fails with one error for each of them and no message.
  if (error instanceof AggregateError && error.errors.length > 0) {
    return normalizeRedisErrorMessage(error.errors[0])
  }
  if (typeof error === 'string') return error
  if (error === null || error === undefined) return 'Unknown Redis error'
  return String(error)
}

function redactRedisSensitiveData(message: string): string {
  return message
    .replace(/(redis(?:s)?:\/\/)([^@/\s]+)@/gi, '$1[REDACTED]@')
    .replace(/(args:\s*\[[^\]]*?"[^"]*?",\s*")[^"]*(")/gi, '$1[REDACTED]$2')
}

function getSafeRedisErrorMessage(error: unknown): string {
  return redactRedisSensitiveData(normalizeRedisErrorMessage(error))
}

function isPermanentRedisConnectionError(message: string): boolean {
  const normalized = message.toLowerCase()

  return (
    normalized.includes('allowlist') ||
    normalized.includes('invalid username-password pair') ||
    normalized.includes('wrongpass') ||
    normalized.includes('authentication failed') ||
    normalized.includes('noauth') ||
    normalized.includes('acl')
  )
}

function toRedisUnavailableError(
  connectionId: string,
  connectionName: string | undefined,
  message: string,
  cause?: KnownRedisProblem
): RedisUnavailableError {
  return new RedisUnavailableError(
    connectionId,
    `Failed to connect to Redis (${connectionName ?? connectionId}): ${message}`,
    connectionName,
    cause
  )
}

function furtherClientsKey(connectionId: string): string {
  return `${connectionId}:further-clients`
}

/**
 * What failed for the log: the connection, or only further clients of a Redis that still serves
 * another one, for example because it has as many as it allows.
 */
function outageKey(connectionId: string, redis?: Redis): string {
  for (const cached of redisConnections.values()) {
    if (cached.connectionId !== connectionId || cached.redis === redis) continue
    if (cached.redis.status === 'ready') return furtherClientsKey(connectionId)
  }
  return connectionId
}

function describeConnection(connectionId: string, connectionName: string | undefined): string {
  return connectionName ? `${connectionName}, ${connectionId}` : connectionId
}

function disconnectRedisClient(redis: Redis) {
  try {
    redis.disconnect(false)
  } catch {
    // Ignore cleanup failures; connection is already unhealthy.
  }
}

/** Lets commands already sent finish, then closes the socket even if Redis never answers. */
function closeRedisClient(redis: Redis) {
  if (redis.status !== 'ready') {
    disconnectRedisClient(redis)
    return
  }
  const timer = setTimeout(() => disconnectRedisClient(redis), REDIS_QUIT_TIMEOUT_MS)
  timer.unref?.()
  redis
    .quit()
    .catch(() => disconnectRedisClient(redis))
    .finally(() => clearTimeout(timer))
}

/**
 * Detach a queue from its shared client; the client itself stays open. Waits for BullMQ's own
 * startup to settle first, because it reports a late failure on an emitter close() has emptied.
 */
function detachQueue(queue: Queue) {
  const detach = async () => {
    await queue.close()
    // Queue.close() leaves the scheduler it created for getJobSchedulers() on the client
    await (
      queue as unknown as { _jobScheduler?: { close(): Promise<void> } }
    )._jobScheduler?.close()
  }
  queue.client.then(detach, detach).catch(() => {})
}

/** Forget a client and the queues built on it. Returns false when it was already replaced. */
function forgetRedisClient(connectionKey: string, redis: Redis): boolean {
  if (redisConnections.get(connectionKey)?.redis !== redis) return false
  redisConnections.delete(connectionKey)
  for (const [queueKey, cached] of queues) {
    if (cached.connectionKey !== connectionKey) continue
    queues.delete(queueKey)
    detachQueue(cached.queue)
  }
  return true
}

/**
 * ioredis never reconnects a client that gave up retrying, so its queues would fail with
 * "Connection is closed" until restart. Drop them all and count the loss as one connect failure,
 * so the next caller rebuilds after the usual backoff rather than reconnecting on every tick.
 */
function handleRedisClientEnd(connectionKey: string, redis: Redis) {
  const cached = redisConnections.get(connectionKey)
  if (!cached || !forgetRedisClient(connectionKey, redis)) return
  const { connectionId, label } = cached
  const message = redisErrorCauses.get(redis) ?? 'Connection is closed.'
  // A server that hangs up without an error gives ioredis nothing to report.
  if (!redisOutages.isDown(connectionId)) redisOutages.failed(connectionId, label, message)
  const recentFailure = recentRedisConnectionFailures.get(connectionKey)
  if (!recentFailure || Date.now() >= recentFailure.retryAt) {
    recordRedisConnectionFailure(connectionKey, message, knownProblems.get(redis))
  }
}

/** Close the cached client of a connection that was deleted, disabled, or pointed elsewhere. */
export function closeRedisConnection(connectionId: string) {
  connectorHub.revoke(connectionId)
  redisOutages.forget(connectionId)
  redisOutages.forget(furtherClientsKey(connectionId))
  queueOutages.forget(connectionId)
  for (const [connectionKey, cached] of redisConnections) {
    if (cached.connectionId !== connectionId) continue
    forgetRedisClient(connectionKey, cached.redis)
    closeRedisClient(cached.redis)
  }
}

/** Whether a client of this connection is being served right now. */
export function hasOpenRedisClient(connectionId: string): boolean {
  for (const cached of redisConnections.values()) {
    if (cached.connectionId === connectionId && cached.redis.status === 'ready') return true
  }
  return false
}

/** Lets the next caller connect at once instead of waiting for the backoff to pass. */
export function forgetRedisFailures(connectionId: string) {
  const prefix = JSON.stringify([connectionId]).slice(0, -1)
  for (const key of recentRedisConnectionFailures.keys()) {
    if (key.startsWith(prefix)) recentRedisConnectionFailures.delete(key)
  }
}

/** Release queues and clients nobody has used for a while. Runs at most once a minute. */
function sweepIdleRedis() {
  const now = Date.now()
  if (now - lastSweepAt < REDIS_SWEEP_INTERVAL_MS) return
  lastSweepAt = now

  for (const [queueKey, cached] of queues) {
    if (now - cached.lastUsedAt < QUEUE_IDLE_MS) continue
    queues.delete(queueKey)
    detachQueue(cached.queue)
  }
  for (const [connectionKey, cached] of redisConnections) {
    if (now - cached.lastUsedAt < REDIS_IDLE_MS) continue
    forgetRedisClient(connectionKey, cached.redis)
    closeRedisClient(cached.redis)
  }
  for (const [key, failure] of recentRedisConnectionFailures) {
    if (now - failure.retryAt >= REDIS_FAILURE_RETENTION_MS)
      recentRedisConnectionFailures.delete(key)
  }
  redisOutages.prune()
  queueOutages.prune()
}

let resolveHostname = async (hostname: string): Promise<string[]> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const addresses = await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`getaddrinfo timed out for ${hostname}`)),
          REDIS_DNS_TIMEOUT_MS
        )
      }),
    ])
    return addresses.map(({ address }) => address)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fail before creating a socket when the host does not resolve or must not be connected to. Bun
 * never frees a socket whose DNS lookup failed, so this keeps deleted hosts from leaking memory on
 * every attempt.
 */
export function assertCanDial(connectionUrl: string): Promise<void> {
  return assertRedisTarget(connectionUrl, resolveHostname)
}

/** For a client that connects by itself, not through a private-network connector. */
export function buildDialOptions(
  options?: RedisConnectionOptions
): Pick<RedisOptions, 'tls' | 'Connector'> {
  const dialOptions = buildIoRedisConnectionOptions(options)
  if (!refusesInternalRedis()) return dialOptions
  const Connector = createVerifiedConnector((target) =>
    resolvePublicAddresses(target, resolveHostname)
  )
  return { ...dialOptions, Connector }
}

/**
 * For an address that is about to be saved. One that does not resolve is accepted here, since its
 * Redis may not exist yet.
 */
export async function findRefusedAddress(
  connectionUrl: string
): Promise<InternalRedisAddressError | null> {
  if (!refusesInternalRedis()) return null
  try {
    await assertCanDial(connectionUrl)
  } catch (error) {
    if (error instanceof InternalRedisAddressError) return error
  }
  return null
}

/**
 * A connector that is away needs no socket and no backoff, because asking for it costs nothing.
 * Fails at once unless it is expected back within seconds.
 */
async function assertConnectorOnline(
  connectionId: string,
  connectionName: string | undefined
): Promise<void> {
  try {
    await connectorHub.waitUntilOnline(connectionId)
  } catch (error) {
    if (!(error instanceof ConnectorError)) throw error
    redisOutages.failed(
      connectionId,
      describeConnection(connectionId, connectionName),
      error.message
    )
    throw toRedisUnavailableError(connectionId, connectionName, error.message, error)
  }
}

/** Whatever failed before, a connector that just came online deserves a fresh attempt. */
connectorHub.onOnline(forgetRedisFailures)

/** Key of the shared client, and of the backoff of every client and queue for one connection. */
function redisFailureKey(
  connectionId: string,
  connectionUrl: string,
  options?: RedisConnectionOptions
): string {
  const key = [connectionId, connectionUrl, options?.allowSelfSignedCerts ?? false]
  const separate = options?.background && isConnectorRedisUrl(connectionUrl)
  return JSON.stringify(separate ? [...key, 'background'] : key)
}

function assertNotBackingOff(
  failureKey: string,
  connectionId: string,
  connectionName: string | undefined
) {
  const recentFailure = recentRedisConnectionFailures.get(failureKey)
  if (recentFailure && Date.now() < recentFailure.retryAt) {
    throw toRedisUnavailableError(
      connectionId,
      connectionName,
      recentFailure.message,
      recentFailure.cause
    )
  }
}

function markPermanentRedisFailure(failureKey: string, message: string, cause?: KnownRedisProblem) {
  const previous = recentRedisConnectionFailures.get(failureKey)
  recentRedisConnectionFailures.set(failureKey, {
    message,
    permanent: true,
    consecutive: previous?.consecutive ?? 0,
    retryAt: Math.max(previous?.retryAt ?? 0, Date.now() + REDIS_FAILURE_COOLDOWN_MS),
    cause,
  })
}

function recordRedisConnectionFailure(
  failureKey: string,
  message: string,
  cause?: KnownRedisProblem
) {
  // Asking a connector that has no room costs little, and there may be room again in seconds.
  const consecutive =
    cause?.problem === 'connector_busy'
      ? 1
      : (recentRedisConnectionFailures.get(failureKey)?.consecutive ?? 0) + 1
  const permanent = isPermanentRedisConnectionError(message)
  const backoffMs = Math.min(
    REDIS_FAILURE_BACKOFF_BASE_MS * 2 ** (consecutive - 1),
    REDIS_FAILURE_BACKOFF_MAX_MS
  )
  recentRedisConnectionFailures.set(failureKey, {
    message,
    permanent,
    consecutive,
    retryAt: Date.now() + (permanent ? Math.max(backoffMs, REDIS_FAILURE_COOLDOWN_MS) : backoffMs),
    cause,
  })
}

/**
 * A client for an address that somebody entered. ioredis takes options from the address too, and
 * reads some addresses differently from `URL`, so look at what came out before connecting.
 */
export function createClientForAddress(connectionUrl: string, options: RedisOptions): Redis {
  const redis = new Redis(connectionUrl, { ...options, lazyConnect: true })
  if (redis.options.path && !allowsLocalSockets(env)) {
    redis.disconnect()
    throw new Error('Unix sockets are not supported.')
  }
  return redis
}

function buildRedisClient(
  connectionId: string,
  connectionUrl: string,
  cacheKey: string,
  failureKey: string,
  label: string,
  options?: RedisConnectionOptions
): Redis {
  const common: RedisOptions = {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    retryStrategy: (attempts) => {
      if (attempts > REDIS_MAX_RECONNECT_ATTEMPTS) return null
      return Math.min(attempts * REDIS_RECONNECT_BASE_DELAY_MS, REDIS_RECONNECT_MAX_DELAY_MS)
    },
  }
  const redis = isDemoRedisUrl(connectionUrl)
    ? new Redis({ ...common, ...demoRedisOptions(connectionUrl) })
    : createClientForAddress(connectionUrl, {
        ...common,
        // The connector does TLS itself, so the certificate option does not apply to it.
        ...(isConnectorRedisUrl(connectionUrl)
          ? { Connector: createIoRedisConnector(connectionId) }
          : buildDialOptions(options)),
      })

  redis.on('error', (error) => {
    const message = getSafeRedisErrorMessage(error)
    if (error instanceof ConnectorError || error instanceof InternalRedisAddressError) {
      knownProblems.set(redis, error)
    }

    const permanent = isPermanentRedisConnectionError(message)
    const previous = redisErrorCauses.get(redis)
    const generic = /^connection is closed/i.test(message)
    const failed = outageKey(connectionId, redis)
    if (!generic || !redisOutages.isDown(failed)) redisOutages.failed(failed, label, message)
    if (permanent || !previous || !(generic || isPermanentRedisConnectionError(previous))) {
      redisErrorCauses.set(redis, message)
    }

    if (permanent) {
      markPermanentRedisFailure(failureKey, message, knownProblems.get(redis))
      forgetRedisClient(cacheKey, redis)
      disconnectRedisClient(redis)
    } else if (error instanceof StreamAbortError) {
      // The connector refuses to reconnect this client, which fails its commands with this error.
      forgetRedisClient(cacheKey, redis)
    } else if (error instanceof ConnectorError && redis.status === 'ready') {
      // ioredis would send commands without a reply again on the next stream. Redis may have run
      // them already, so that adds a job twice. End them instead; the next caller gets a new client
      // without a backoff.
      forgetRedisClient(cacheKey, redis)
      disconnectRedisClient(redis)
    }
  })

  redis.on('ready', () => {
    // Whoever got this client, a further one was accepted.
    redisOutages.recovered(connectionId, label)
    redisOutages.recovered(furtherClientsKey(connectionId), label)
  })
  redis.on('end', () => handleRedisClientEnd(cacheKey, redis))

  return redis
}

/**
 * Get or create a Redis connection for the given connection ID and URL.
 */
export async function getRedis(
  connectionId: string,
  connectionUrl: string,
  connectionName?: string,
  options?: RedisConnectionOptions,
  lifecycle: RedisClientLifecycle = {}
): Promise<Redis> {
  const shouldCache = lifecycle.cache !== false
  const sharedCacheKey = redisFailureKey(connectionId, connectionUrl, options)
  const cacheKey = shouldCache ? sharedCacheKey : `caller-owned:${sharedCacheKey}`
  const viaConnector = isConnectorRedisUrl(connectionUrl)
  const label = describeConnection(connectionId, connectionName)
  if (viaConnector) await assertConnectorOnline(connectionId, connectionName)
  if (shouldCache) {
    const cached = redisConnections.get(cacheKey)
    if (cached && cached.redis.status !== 'end') {
      cached.lastUsedAt = Date.now()
      sweepIdleRedis()
      return cached.redis
    }
    if (cached) handleRedisClientEnd(cacheKey, cached.redis)
  }
  sweepIdleRedis()

  // Shared and caller-owned clients back off together, so background probes and UI requests
  // cannot each keep retrying a dead host.
  assertNotBackingOff(sharedCacheKey, connectionId, connectionName)

  if (shouldCache) {
    const inFlightConnection = redisConnectionPromises.get(cacheKey)
    if (inFlightConnection) {
      return inFlightConnection
    }
  }

  const connectPromise = (async () => {
    let redis: Redis | undefined
    let readyTimer: ReturnType<typeof setTimeout> | undefined

    try {
      if (!viaConnector && !isDemoRedisUrl(connectionUrl)) await assertCanDial(connectionUrl)
      const client = buildRedisClient(
        connectionId,
        connectionUrl,
        cacheKey,
        sharedCacheKey,
        label,
        options
      )
      redis = client
      readyTimer = setTimeout(() => {
        redisErrorCauses.set(client, 'Timed out waiting for Redis to respond')
        disconnectRedisClient(client)
      }, REDIS_READY_TIMEOUT_MS)
      await client.connect()
      if (shouldCache) {
        redisConnections.set(cacheKey, {
          redis: client,
          connectionId,
          label,
          lastUsedAt: Date.now(),
        })
      }
      recentRedisConnectionFailures.delete(sharedCacheKey)
      if (shouldCache) console.log(`✅ Connected to Redis: ${connectionName ?? connectionId}`)
      return client
    } catch (error) {
      const message = (redis && redisErrorCauses.get(redis)) ?? getSafeRedisErrorMessage(error)
      const cause = redis
        ? knownProblems.get(redis)
        : error instanceof InternalRedisAddressError
          ? error
          : undefined
      redisOutages.failed(outageKey(connectionId, redis), label, message)
      recordRedisConnectionFailure(sharedCacheKey, message, cause)
      if (redis) disconnectRedisClient(redis)
      throw toRedisUnavailableError(connectionId, connectionName, message, cause)
    } finally {
      clearTimeout(readyTimer)
      if (shouldCache) redisConnectionPromises.delete(cacheKey)
    }
  })()

  if (shouldCache) redisConnectionPromises.set(cacheKey, connectPromise)
  return connectPromise
}

/**
 * Discover queues for a specific Redis connection.
 */
export async function discoverQueues(
  connectionId: string,
  connectionUrl: string,
  prefix = 'bull',
  options?: RedisConnectionOptions
): Promise<Array<string>> {
  const queueNames = new Set<string>()
  let cursor = '0'

  do {
    const page = await scanQueuesPage(
      connectionId,
      connectionUrl,
      cursor,
      DEFAULT_QUEUE_SCAN_COUNT,
      prefix,
      options
    )
    cursor = page.cursor
    for (const queueName of page.queueNames) {
      queueNames.add(queueName)
    }
  } while (cursor !== '0')

  return Array.from(queueNames)
}

export interface QueueScanPage {
  cursor: string
  queueNames: string[]
}

export async function scanQueuesPage(
  connectionId: string,
  connectionUrl: string,
  cursor = '0',
  count = DEFAULT_QUEUE_SCAN_COUNT,
  prefix = 'bull',
  options?: RedisConnectionOptions
): Promise<QueueScanPage> {
  const redisClient = await getRedis(connectionId, connectionUrl, undefined, options)
  const scanCount = Math.max(100, count)
  const escapedPrefix = prefix.replace(/[\\*?[\]]/g, '\\$&')
  const [nextCursor, keys] = await redisClient.scan(
    cursor,
    'MATCH',
    `${escapedPrefix}:*:meta`,
    'COUNT',
    scanCount
  )

  const queueNames = new Set<string>()
  for (const key of keys) {
    const queueName = extractQueueNameFromMetaKey(key)
    if (queueName) {
      queueNames.add(queueName)
    }
  }

  return {
    cursor: nextCursor,
    queueNames: Array.from(queueNames),
  }
}

/**
 * Debug: Get all prefix:* keys to understand the Redis structure.
 */
export async function debugGetBullKeys(
  connectionId: string,
  connectionUrl: string,
  prefix = 'bull',
  options?: RedisConnectionOptions
): Promise<string[]> {
  const redisClient = await getRedis(connectionId, connectionUrl, undefined, options)
  const escapedPrefix = prefix.replace(/[\\*?[\]]/g, '\\$&')
  const keys: string[] = []
  let cursor = '0'

  do {
    const [nextCursor, foundKeys] = await redisClient.scan(
      cursor,
      'MATCH',
      `${escapedPrefix}:*`,
      'COUNT',
      100
    )
    cursor = nextCursor
    keys.push(...foundKeys)
  } while (cursor !== '0')

  return keys.sort()
}

/**
 * BullMQ keeps the `meta` key as long as a queue is there, also when it is empty, and discovery
 * goes by the same key.
 */
async function assertQueueExists(redis: Redis, prefix: string, name: string): Promise<void> {
  const key = `${prefix}:${name}:meta`
  const exists = await redis.exists(key).then(
    (count) => count > 0,
    async (error) => {
      // A Redis user may lack EXISTS, but none can use BullMQ without HGETALL. Anything else, such as
      // a lost connection, has to be reported as what it is.
      if (!/NOPERM|unknown command|can't run this command/i.test(String(error))) throw error
      return Object.keys(await redis.hgetall(key)).length > 0
    }
  )
  if (!exists) throw new QueueNotFoundError(name)
}

export interface GetQueueOptions {
  /**
   * Hand out the queue without asking whether it exists. Only for reading, such as for a list of
   * queues of which one was just deleted: most changes to a missing queue would create it.
   */
  allowMissing?: boolean
}

/**
 * Get the shared BullMQ handle of a queue that exists in Redis. Throws `QueueNotFoundError` if it
 * does not: names come from URLs and tool calls, and Durabull must never create a queue.
 */
export async function getQueue(
  connectionId: string,
  connectionUrl: string,
  name: string,
  prefix = 'bull',
  options?: RedisConnectionOptions,
  { allowMissing = false }: GetQueueOptions = {}
): Promise<Queue> {
  assertDemoQueue(connectionUrl, name)
  const connectionKey = redisFailureKey(connectionId, connectionUrl, options)
  const cacheKey = JSON.stringify([connectionKey, prefix, name])

  if (isConnectorRedisUrl(connectionUrl)) await assertConnectorOnline(connectionId, undefined)
  const client = redisConnections.get(connectionKey)
  if (client?.redis.status === 'end') handleRedisClientEnd(connectionKey, client.redis)

  const findCached = (): Queue | undefined => {
    const cached = queues.get(cacheKey)
    const shared = redisConnections.get(connectionKey)
    if (!cached || !shared) return undefined
    cached.lastUsedAt = shared.lastUsedAt = Date.now()
    return cached.queue
  }

  const cachedQueue = findCached()
  const cachedRedis = redisConnections.get(connectionKey)?.redis
  sweepIdleRedis()
  if (cachedQueue && cachedRedis) {
    // It may have been deleted since it was opened.
    if (!allowMissing) await assertQueueExists(cachedRedis, prefix, name)
    return cachedQueue
  }

  assertNotBackingOff(connectionKey, connectionId, undefined)
  const redis = await getRedis(connectionId, connectionUrl, undefined, options)
  if (!allowMissing) await assertQueueExists(redis, prefix, name)
  // Another caller may have built this queue in the meantime
  const concurrentQueue = findCached()
  if (concurrentQueue) return concurrentQueue

  // Given a client instance, BullMQ sends its commands through it and never closes it.
  // Without `skipMetasUpdate` it writes the `meta` key right here, which creates a missing queue and
  // overwrites the event limit of an existing one.
  const queue = new Queue(name, { connection: redis, prefix, skipMetasUpdate: true })

  // Connection errors reach every queue on the client, which has already logged and acted on them.
  queue.on('error', (error) => {
    if (redisOutages.isDown(connectionId)) return
    queueOutages.failed(connectionId, `${name}, ${connectionId}`, getSafeRedisErrorMessage(error))
  })

  queues.set(cacheKey, { queue, connectionKey, lastUsedAt: Date.now() })
  const onStarted = () => queueOutages.recovered(connectionId, connectionId)
  queue.client.then(onStarted, (error) => {
    // BullMQ could not start on an open client, for example because INFO is not permitted
    if (queues.get(cacheKey)?.queue !== queue) return
    queues.delete(cacheKey)
    detachQueue(queue)
    const recentFailure = recentRedisConnectionFailures.get(connectionKey)
    if (!recentFailure || Date.now() >= recentFailure.retryAt) {
      const message = getSafeRedisErrorMessage(error)
      if (!redisOutages.isDown(connectionId)) {
        queueOutages.failed(connectionId, connectionId, message)
      }
      recordRedisConnectionFailure(connectionKey, message)
    }
  })

  return queue
}

/**
 * Safely fetch workers, returning empty array if CLIENT LIST permission is unavailable
 */
export async function safeGetWorkers(queue: Queue): Promise<Array<Record<string, string>>> {
  try {
    return await listQueueWorkers(queue)
  } catch (error) {
    console.warn(
      `❌ Could not fetch workers for queue ${queue.name}:`,
      error instanceof Error ? error.message : 'unknown error'
    )
    return []
  }
}

export const __redisTestUtils = {
  setHostnameResolver(resolver: (hostname: string) => Promise<string[]>) {
    resolveHostname = resolver
  },
}
