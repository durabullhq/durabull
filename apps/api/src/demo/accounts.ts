import { randomBytes, randomUUID } from 'node:crypto'
import { demoAccountRepository, serviceAccountRepository } from '@durabull/dal'
import { env } from '@durabull/env'
import {
  DEMO_QUEUE_NAMES,
  type Logger,
  seedDemoStore,
  startDemoFleet,
} from '@durabull/fleet-demo-workload'
import {
  getCanonicalMcpResourceUri,
  MCP_ALL_SCOPES,
  normalizeResourceUri,
} from '@durabull/mcp/auth'
import {
  demoOrganizationId,
  demoUserId,
  leaseIdFromDemoRedisUrl,
} from '@durabull/utils/demo-account'
import { Redis, type RedisOptions } from 'ioredis'
import { closeRedisConnection } from '../lib/redis'
import { parseRedisInfo } from '../lib/redis-health'
import {
  type DemoOpening,
  type DemoRefusal,
  recordVisitEnded,
  recordVisitRefused,
  recordVisitStarted,
} from './analytics'
import { type DemoConfig, IDLE_LIMIT_MS, VISIT_LIMIT_MS } from './config'
import type { KvStoreEvents, KvUsage } from './kv-store'
import { PressureGauge } from './pressure'
import type { DemoDirectory } from './registry'
import { createSecret, sha256 } from './secrets'
import { createDemoRows, type DemoStoreHealth } from './seed'
import { DEMO_ORGANIZATION_NAME } from './seed-names'

const MINUTE_MS = 60_000
const CHECK_EVERY_MS = 15_000
const SWEEP_EVERY_MS = 10 * MINUTE_MS
/** No visit of any process is older, not even one that ends slowly. */
const LEFTOVER_AFTER_MS = VISIT_LIMIT_MS + 15 * MINUTE_MS
const MAX_STARTING = 3
/** People in one office share an address, so more than one. */
const MAX_PER_CLIENT = 3
/** Takes about a second. */
const PREPARE_TIMEOUT_MS = 10_000
const STOP_FLEET_TIMEOUT_MS = 3_000
/** The generator keeps far fewer. More means that somebody is filling the store. */
const MAX_KEYS = 4_000
/** Over a whole visit. The rules of the account itself cause a handful. */
const MAX_INCIDENTS = 300
/** Ten accounts that nobody has added anything to fill a third. */
const MAX_FILLED = 0.8

export interface DemoVisit {
  readonly id: string
  readonly organization: { id: string; name: string; slug: string }
  readonly userId: string
  readonly connectionId: string
  readonly startedAt: number
  /** Whatever the visitor does, it is over then. */
  readonly endsAt: number
  lastUsedAt: number
  /** Limits what a visitor can store: bytes sent in changes so far. */
  changedBytes: number
  /** How many the visitor has added. */
  rulesAndSchedules: number
  jobs: number
  /** How many the rules of this account have caused. */
  incidents: number
  /** Changes the visitor made, and requests of their agent. Only for the statistics. */
  changes: number
  agentRequests: number
  /** Requests that are being answered or wait for that. */
  pending: number
}

interface Lease extends DemoVisit {
  tokenHash: string
  /** Where the visitor comes from, so that nobody takes every account. Only kept in memory. */
  client: string | null
  /** Who that is for the statistics. */
  opening: DemoOpening | null
  prefix: string
  /** Number of the database in the KV store. 0 belongs to nobody. */
  place: number
  /** Set once the account can be used. */
  redis: RedisOptions | null
  preparing: Promise<void> | null
  fleet: { stop(): Promise<void> } | null
  agent: Promise<{ token: string; expiresAt: number }> | null
  agentTokenHash: string | null
  ending: Promise<void> | null
}

export type EndReason =
  | 'restart'
  | 'left'
  | 'idle'
  | 'time'
  | 'pressure'
  | 'abuse'
  | 'store'
  | 'stop'

/** The part of the store that accounts need, so that tests can stand in for it. */
export interface KvStore {
  readonly isReady: boolean
  start(): Promise<void>
  stop(): Promise<void>
  open(database: number, name: string, prefix: string): Promise<RedisOptions>
  close(database: number, name: string): Promise<void>
  usage(): Promise<KvUsage>
}

const isUsable = (lease: Lease) => lease.redis !== null && lease.ending === null

const loggedAt = new Map<string, number>()

/**
 * Only errors: failing jobs, which the generator warns about, are what it is there for. And each
 * once a minute, because ninety workers repeat the same one many times a second.
 */
const fleetLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error(event, text) {
    if (Date.now() - (loggedAt.get(event) ?? 0) < MINUTE_MS) return
    loggedAt.set(event, Date.now())
    console.error(`[demo] ${event}: ${text}`)
  },
  child: () => fleetLogger,
}

/**
 * Lends demo accounts to visitors (docs/adr/0004). Who has which one is only in memory: a visit
 * ends with the process, and nothing in the database lets anybody back into it.
 */
export class DemoAccounts implements DemoDirectory {
  readonly hostname: string
  readonly queueNames = DEMO_QUEUE_NAMES
  private readonly limit: number
  private readonly leases = new Map<string, Lease>()
  private readonly places: number[]
  private readonly gauge: PressureGauge
  private readonly store: KvStore
  private starting = 0
  private timers: ReturnType<typeof setInterval>[] = []
  private stopped = false

  constructor(
    config: Pick<DemoConfig, 'hostname' | 'accounts' | 'memoryLimitBytes'>,
    createStore: (events: KvStoreEvents) => KvStore
  ) {
    this.hostname = config.hostname
    this.limit = config.accounts
    this.gauge = new PressureGauge(config.memoryLimitBytes ?? undefined)
    this.places = Array.from({ length: config.accounts }, (_, index) => index + 1)
    this.store = createStore({ onLost: () => void this.endAll('store') })
  }

  async start(): Promise<void> {
    // Before the store: it is tried again when it fails, and then no visit may be without limits.
    this.gauge.start()
    const every = (ms: number, task: () => Promise<unknown>) => {
      const timer = setInterval(
        () => void task().catch((error) => console.error('[demo] Check failed:', message(error))),
        ms
      )
      timer.unref?.()
      this.timers.push(timer)
    }
    every(CHECK_EVERY_MS, () => this.check())
    every(SWEEP_EVERY_MS, removeLeftovers)
    void removeLeftovers().catch((error) =>
      console.error('[demo] Could not remove old demo accounts:', message(error))
    )
    await this.store.start()
  }

  /** Ends all visits and removes what they left. The process is about to end. */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    for (const timer of this.timers) clearInterval(timer)
    this.gauge.stop()
    await this.endAll('stop')
    await this.store.stop()
  }

  get active(): number {
    return this.leases.size
  }

  status(): string {
    return `${this.limit} accounts, ${this.gauge.describe()}`
  }

  connectionIds(): string[] {
    return [...this.leases.values()].filter(isUsable).map(({ connectionId }) => connectionId)
  }

  private findByConnection(connectionId: string): Lease | undefined {
    return [...this.leases.values()].find((lease) => lease.connectionId === connectionId)
  }

  mayAddIncident(connectionId: string): boolean {
    const lease = this.findByConnection(connectionId)
    return lease !== undefined && isUsable(lease) && lease.incidents < MAX_INCIDENTS
  }

  countIncident(connectionId: string): void {
    const lease = this.findByConnection(connectionId)
    if (lease) lease.incidents += 1
  }

  redisOptions(connectionUrl: string): RedisOptions | null {
    const lease = this.leases.get(leaseIdFromDemoRedisUrl(connectionUrl) ?? '')
    return lease && isUsable(lease) ? lease.redis : null
  }

  findByToken(token: string | undefined): DemoVisit | null {
    return token ? this.find('tokenHash', token) : null
  }

  findByAgentToken(token: string | null): DemoVisit | null {
    return token ? this.find('agentTokenHash', token) : null
  }

  private find(field: 'tokenHash' | 'agentTokenHash', token: string): Lease | null {
    const wanted = sha256(token)
    for (const lease of this.leases.values()) {
      if (lease[field] === wanted && isUsable(lease)) return lease
    }
    return null
  }

  private refusal(client: string | null): DemoRefusal | null {
    if (this.stopped || !this.store.isReady) return 'unavailable'
    if (this.starting >= MAX_STARTING) return 'busy'
    if (client) {
      const theirs = [...this.leases.values()].filter((lease) => lease.client === client)
      if (theirs.length >= MAX_PER_CLIENT) return 'same_address'
    }
    return this.gauge.read() === 'none' ? null : 'pressure'
  }

  /** Whether a visit could be followed by another one now. Its own place becomes free for that. */
  mayStartOver(): boolean {
    return this.refusal(null) === null
  }

  /** Null when every account is taken or the server has enough to do. */
  async open(
    client: string | null,
    opening: DemoOpening | null = null
  ): Promise<{ token: string; visit: DemoVisit } | null> {
    const refuse = (reason: DemoRefusal) => {
      if (opening) recordVisitRefused(opening, reason, this.active)
      return null
    }
    const refusal = this.refusal(client)
    if (refusal) return refuse(refusal)
    const place = this.places.shift()
    if (place === undefined) return refuse('full')

    const token = createSecret()
    const id = randomBytes(12).toString('hex')
    const suffix = randomBytes(4).toString('hex')
    const now = Date.now()
    const lease: Lease = {
      id,
      tokenHash: sha256(token),
      organization: {
        id: demoOrganizationId(id),
        name: DEMO_ORGANIZATION_NAME,
        slug: `demo-${suffix}`,
      },
      userId: demoUserId(id),
      connectionId: randomUUID(),
      startedAt: now,
      endsAt: now + VISIT_LIMIT_MS,
      lastUsedAt: now,
      changedBytes: 0,
      rulesAndSchedules: 0,
      jobs: 0,
      incidents: 0,
      changes: 0,
      agentRequests: 0,
      pending: 0,
      client,
      opening: null,
      prefix: `shop-${suffix}`,
      place,
      redis: null,
      preparing: null,
      fleet: null,
      agent: null,
      agentTokenHash: null,
      ending: null,
    }
    this.leases.set(id, lease)
    this.starting += 1
    try {
      lease.preparing = this.prepare(lease)
      await withinTime(lease.preparing, PREPARE_TIMEOUT_MS)
      // The store may have been lost, or the server told to stop, in the meantime.
      if (!isUsable(lease)) throw new Error('It ended while it was prepared')
      console.log(`[demo] A visit began: ${this.active} of ${this.limit}, ${this.gauge.describe()}`)
      if (opening) recordVisitStarted(opening, this.active)
      lease.opening = opening
      return { token, visit: lease }
    } catch (error) {
      console.error('[demo] Could not prepare an account:', message(error))
      // Nobody waits for the cleanup, which first waits for what is still being prepared.
      void this.end(lease, 'store')
      return refuse('failed')
    } finally {
      this.starting -= 1
    }
  }

  private async prepare(lease: Lease): Promise<void> {
    const redis = await this.store.open(lease.place, lease.id, lease.prefix)
    await this.fill(lease, redis)
    lease.fleet = await startDemoFleet(redis, lease.prefix, fleetLogger)
    lease.redis = redis
  }

  private async fill(lease: Lease, options: RedisOptions): Promise<void> {
    const redis = new Redis({ ...options, lazyConnect: true, maxRetriesPerRequest: 1 })
    redis.on('error', () => {})
    try {
      await redis.connect()
      const history = await seedDemoStore(redis, lease.prefix, lease.startedAt)
      const health = readHealth(await redis.info())
      await demoAccountRepository.create(
        createDemoRows(
          {
            leaseId: lease.id,
            slug: lease.organization.slug,
            prefix: lease.prefix,
            connectionId: lease.connectionId,
          },
          history,
          health,
          lease.startedAt
        )
      )
    } finally {
      redis.disconnect()
    }
  }

  /** A token with which the visitor's own agent can use this account over MCP. */
  createAgentToken(visit: DemoVisit): Promise<{ token: string; expiresAt: number }> {
    const lease = this.leases.get(visit.id)
    if (!lease || lease.ending) return Promise.reject(new Error('The demo has ended'))
    lease.agent ??= (async () => {
      const expiresAt = lease.endsAt
      const { token } = await serviceAccountRepository.create({
        organizationId: lease.organization.id,
        name: 'Your agent',
        description: 'Ends with this demo.',
        scopes: [...MCP_ALL_SCOPES],
        resource: normalizeResourceUri(getCanonicalMcpResourceUri(env.APP_BASE_URL)),
        expiresAt: new Date(expiresAt),
        createdByUserId: lease.userId,
      })
      lease.agentTokenHash = sha256(token)
      return { token, expiresAt }
    })().catch((error) => {
      lease.agent = null
      throw error
    })
    return lease.agent
  }

  /** Takes the account back. Nobody can use it from the first line on, even if the rest fails. */
  end(visit: DemoVisit, reason: EndReason): Promise<void> {
    const lease = this.leases.get(visit.id)
    if (!lease) return Promise.resolve()
    lease.ending ??= this.release(lease, reason)
    return lease.ending
  }

  private async release(lease: Lease, reason: EndReason): Promise<void> {
    // Or the rest of the preparation would come after the cleanup and stay.
    await withinTime(lease.preparing, PREPARE_TIMEOUT_MS).catch(() => {})
    const steps: [string, () => Promise<unknown> | undefined][] = [
      ['stop its jobs', () => withinTime(lease.fleet?.stop(), STOP_FLEET_TIMEOUT_MS)],
      ['close its connections', async () => closeRedisConnection(lease.connectionId)],
      ['empty its store', () => this.store.close(lease.place, lease.id)],
      [
        'remove its rows',
        () => demoAccountRepository.remove({ organizationId: lease.organization.id }),
      ],
    ]
    for (const [step, run] of steps) {
      try {
        await run()
      } catch (error) {
        // What stays is unreachable. The next visit empties the store again, the sweep the rows.
        console.error(`[demo] Could not ${step}:`, message(error))
      }
    }
    this.leases.delete(lease.id)
    this.places.push(lease.place)
    const minutes = Math.round((Date.now() - lease.startedAt) / MINUTE_MS)
    console.log(`[demo] A visit of ${minutes} min ended (${reason}): ${this.gauge.describe()}`)
    if (!lease.opening) return
    recordVisitEnded(lease.opening, {
      reason,
      engagedMs: lease.lastUsedAt - lease.startedAt,
      changes: lease.changes,
      agent: lease.agentRequests > 0 ? 'used' : lease.agentTokenHash ? 'offered' : 'none',
    })
  }

  private async endAll(reason: EndReason): Promise<void> {
    await Promise.all([...this.leases.values()].map((lease) => this.end(lease, reason)))
  }

  async check(now = Date.now()): Promise<void> {
    const due = (lease: Lease): EndReason | null => {
      if (now >= lease.endsAt) return 'time'
      return now - lease.lastUsedAt >= IDLE_LIMIT_MS ? 'idle' : null
    }
    for (const lease of this.leases.values()) {
      const reason = due(lease)
      if (reason && isUsable(lease)) void this.end(lease, reason)
    }
    await this.checkStore().catch((error) =>
      // The memory of the server counts all the more when the store does not answer.
      console.error('[demo] Could not check the KV store:', message(error))
    )
    if (this.gauge.read() === 'critical') await this.endAll('pressure')
  }

  private async checkStore(): Promise<void> {
    if (!this.store.isReady) return
    const usage = await this.store.usage()
    this.gauge.setStoreBytes(usage.residentBytes)
    for (const lease of this.leases.values()) {
      if ((usage.keys.get(lease.place) ?? 0) > MAX_KEYS) void this.end(lease, 'abuse')
    }
    // Everybody shares it, and nobody can write any more once it is full.
    const [heaviest] = [...this.leases.values()]
      .filter(isUsable)
      .sort((a, b) => b.changedBytes - a.changedBytes)
    if (usage.filled > MAX_FILLED && heaviest) void this.end(heaviest, 'abuse')
  }
}

/** Accounts of processes that ended without cleaning up, whichever process it was. */
export async function removeLeftovers(): Promise<void> {
  await demoAccountRepository.remove({ createdBefore: new Date(Date.now() - LEFTOVER_AFTER_MS) })
}

function readHealth(info: string): DemoStoreHealth {
  const values = parseRedisInfo(info)
  const read = (name: string) => Number(values[name] ?? 0)
  return {
    usedMemoryBytes: Math.max(1, read('used_memory')),
    residentMemoryBytes: read('used_memory_rss'),
    memoryCapacityBytes: read('maxmemory') || read('total_system_memory') || 1,
    connectedClients: read('connected_clients') + 12,
    maxClients: read('maxclients') || 10_000,
  }
}

async function withinTime(work: Promise<unknown> | null | undefined, ms: number): Promise<void> {
  if (!work) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}
