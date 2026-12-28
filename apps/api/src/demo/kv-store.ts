import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Subprocess } from 'bun'
import { Redis, type RedisOptions } from 'ioredis'
import { hideMemoryFromOtherProcesses } from './process-hardening'

const READY_TIMEOUT_MS = 8_000
const COMMAND_TIMEOUT_MS = 5_000
const STOP_GRACE_MS = 1_500
const RESTART_MIN_MS = 1_000
const RESTART_MAX_MS = 5 * 60_000
/** A store that ran this long counts as healthy again and is restarted quickly. */
const HEALTHY_AFTER_MS = 60_000
const MAX_MEMORY_MB = 64

/** Where the image has it, then what a developer has installed. Both speak the same protocol. */
const BINARIES = ['/usr/local/bin/valkey-server', 'valkey-server', 'redis-server']

export function findKvBinary(): string | null {
  for (const candidate of BINARIES) {
    const path = candidate.startsWith('/')
      ? existsSync(candidate) && candidate
      : Bun.which(candidate)
    if (path) return path
  }
  return null
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const createPassword = () => randomBytes(32).toString('base64url')

/** `databases` has one more than there are accounts, because 0 belongs to nobody. */
export function kvConfig(input: {
  directory: string
  socketPath: string
  passwordHash: string
  databases: number
}): string {
  return [
    // No TCP port at all. Customers can point a connection at any address, this machine included.
    'port 0',
    `unixsocket "${input.socketPath}"`,
    'unixsocketperm 700',
    `user default reset on #${input.passwordHash} ~* &* +@all`,
    `databases ${input.databases}`,
    // Everything in it is made up anew for every visit, so nothing is written to disk.
    'save ""',
    'appendonly no',
    `dir "${input.directory}"`,
    `maxmemory ${MAX_MEMORY_MB}mb`,
    // BullMQ needs it, and it keeps one account from pushing out the jobs of another.
    'maxmemory-policy noeviction',
    'maxclients 400',
    'client-query-buffer-limit 2mb',
    'client-output-buffer-limit normal 16mb 8mb 20',
    'proto-max-bulk-len 1mb',
    'slowlog-max-len 0',
    'loglevel warning',
    '',
  ].join('\n')
}

/**
 * What the server may do with the store on behalf of one visit. Each has a database and a key
 * prefix of its own; the prefix is what the store itself enforces, whatever database is selected.
 */
export function accountAcl(password: string, prefix: string): string[] {
  return [
    'reset',
    'on',
    `#${sha256(password)}`,
    `~${prefix}:*`,
    '+@all',
    '-@admin',
    '-@dangerous',
    '-@pubsub',
    '-@scripting',
    '-client',
    '-move',
    '-copy',
    '-randomkey',
    // BullMQ runs scripts, sorts nothing outside its keys, reads INFO and looks for its workers.
    '+eval',
    '+evalsha',
    '+info',
    '+client|setname',
    '+client|setinfo',
    '+client|list',
  ]
}

export interface KvUsage {
  /** Memory the store takes from the machine. */
  residentBytes: number
  /** Number of keys by database. */
  keys: Map<number, number>
}

export interface KvStoreEvents {
  /** The store and everything in it is gone. It may come back empty. */
  onLost(): void
}

/**
 * The one KV store all demo accounts share: a child process without a network port, without the
 * environment of this process and with a new password every time.
 */
export class DemoKvStore {
  private child: Subprocess | null = null
  private admin: Redis | null = null
  private directory: string | null = null
  private socketPath = ''
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private failures = 0
  private stopped = false

  constructor(
    private readonly binary: string,
    private readonly accounts: number,
    private readonly events: KvStoreEvents
  ) {}

  get isReady(): boolean {
    return this.admin?.status === 'ready'
  }

  async start(): Promise<void> {
    hideMemoryFromOtherProcesses()
    const directory = await mkdtemp(join(tmpdir(), 'durabull-demo-'))
    this.directory = directory
    this.socketPath = join(directory, 'kv.sock')
    const password = createPassword()

    const child = Bun.spawn([this.binary, '-'], {
      // Everything this process knows is in its environment, and none of it is for the store.
      env: {},
      cwd: directory,
      stdin: new Blob([
        kvConfig({
          directory,
          socketPath: this.socketPath,
          passwordHash: sha256(password),
          databases: this.accounts + 1,
        }),
      ]),
      stdout: 'ignore',
      stderr: 'ignore',
    })
    this.child = child
    const startedAt = Date.now()
    void child.exited.then((code) => this.handleExit(child, code, startedAt))

    const deadline = Date.now() + READY_TIMEOUT_MS
    while (!existsSync(this.socketPath)) {
      if (child.exitCode !== null || Date.now() > deadline) {
        child.kill('SIGKILL')
        throw new Error('The KV store of the demo accounts did not start')
      }
      await Bun.sleep(20)
    }
    const admin = new Redis({
      path: this.socketPath,
      password,
      commandTimeout: COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      retryStrategy: (attempts) => (child.exitCode === null ? Math.min(attempts * 50, 500) : null),
    })
    // Whoever sent a command gets the error. A lost store is reported by the process that ended.
    admin.on('error', () => {})
    await admin.connect()
    this.admin = admin
  }

  /** Prepares an empty database and returns how to reach it, as the only one who knows. */
  async open(database: number, name: string, prefix: string): Promise<RedisOptions> {
    const admin = this.requireAdmin()
    const password = createPassword()
    await this.flush(admin, database)
    await admin.call('ACL', 'SETUSER', name, ...accountAcl(password, prefix))
    return { path: this.socketPath, username: name, password, db: database }
  }

  /** Ends every connection of the account and removes what it stored. */
  async close(database: number, name: string): Promise<void> {
    if (!this.admin || this.child?.exitCode !== null) return
    await this.admin.call('ACL', 'DELUSER', name)
    await this.flush(this.admin, database)
  }

  async usage(): Promise<KvUsage> {
    const info = await this.requireAdmin().info()
    return {
      residentBytes: Number(/^used_memory_rss:(\d+)/m.exec(info)?.[1] ?? 0),
      keys: new Map(
        [...info.matchAll(/^db(\d+):keys=(\d+)/gm)].map(([, db, keys]) => [
          Number(db),
          Number(keys),
        ])
      ),
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.admin?.disconnect()
    this.admin = null
    const child = this.child
    this.child = null
    if (child && child.exitCode === null) {
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
      await child.exited
      clearTimeout(timer)
    }
    await this.removeDirectory()
  }

  private requireAdmin(): Redis {
    if (!this.admin) throw new Error('The KV store of the demo accounts is not running')
    return this.admin
  }

  /** In one transaction, so that no other command of this client runs in the wrong database. */
  private async flush(admin: Redis, database: number): Promise<void> {
    const results = await admin.multi().select(database).flushdb('SYNC').select(0).exec()
    const failure = results?.find(([error]) => error)?.[0]
    if (failure) throw failure
  }

  private handleExit(child: Subprocess, code: number, startedAt: number): void {
    if (this.stopped || this.child !== child) return
    this.child = null
    this.admin?.disconnect()
    this.admin = null
    this.failures = Date.now() - startedAt > HEALTHY_AFTER_MS ? 1 : this.failures + 1
    const delay = Math.min(RESTART_MIN_MS * 2 ** (this.failures - 1), RESTART_MAX_MS)
    console.error(`[demo] The KV store ended with code ${code}. Starting it again in ${delay}ms.`)
    this.events.onLost()
    this.restartTimer = setTimeout(async () => {
      await this.removeDirectory()
      if (this.stopped) return
      await this.start().catch((error) => console.error('[demo] KV store failed:', error))
    }, delay)
  }

  private async removeDirectory(): Promise<void> {
    const directory = this.directory
    this.directory = null
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}
