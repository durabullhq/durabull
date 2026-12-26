import { SocketClose } from '@durabull/redis-connector/protocol'
import { CONNECTOR_LIMITS, type ConnectorLimits } from './limits'
import type { ConnectorSession } from './session'
import {
  busyError,
  type ConnectorError,
  offlineError,
  pausedError,
  TunnelBudget,
  type TunnelStream,
} from './tunnel-stream'

/**
 * The connectors that have a socket to this process, by connection id. Knows nothing of HTTP or the
 * database, so the Redis client code can use it. Empty while connectors are turned off.
 */
export class ConnectorHub {
  readonly budget: TunnelBudget
  /** Grows with every change of access, so a login that overlaps one is checked again. */
  changes = 0

  private readonly sessions = new Map<string, ConnectorSession[]>()
  private readonly lostAt = new Map<string, number>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly onlineListeners = new Set<(connectionId: string) => void>()
  private count = 0
  private waiting = 0
  private expectAllUntil = 0
  /** Did not come while a request waited, so nobody waits again until it was here. */
  private readonly missing = new Set<string>()
  private changeListener: (() => void) | null = null

  constructor(readonly limits: ConnectorLimits = CONNECTOR_LIMITS) {
    this.budget = new TunnelBudget(limits)
  }

  get size(): number {
    return this.count
  }

  get connectionIds(): string[] {
    return [...this.sessions.keys()]
  }

  all(): ConnectorSession[] {
    return [...this.sessions.values()].flat()
  }

  isOnline(connectionId: string): boolean {
    return this.sessions.has(connectionId)
  }

  /** The process just started: connectors are still on their way here. */
  expectConnectors(): void {
    this.expectAllUntil = Date.now() + this.limits.startupGraceMs
  }

  onOnline(listener: (connectionId: string) => void): void {
    this.onlineListeners.add(listener)
  }

  onAccessChange(listener: (() => void) | null): void {
    this.changeListener = listener
  }

  add(session: ConnectorSession): void {
    const { connectionId } = session
    const sessions = this.sessions.get(connectionId) ?? []
    if (sessions.length >= this.limits.sessionsPerConnection) {
      // The oldest is the most likely to be a leftover of a connector that crashed.
      const oldest = sessions[0] as ConnectorSession
      this.remove(oldest)
      oldest.close(SocketClose.Replaced)
    }
    this.sessions.set(connectionId, [...(this.sessions.get(connectionId) ?? []), session])
    this.count += 1
    this.lostAt.delete(connectionId)
    this.missing.delete(connectionId)
    for (const listener of this.onlineListeners) listener(connectionId)
    const waiters = this.waiters.get(connectionId)
    this.waiters.delete(connectionId)
    for (const resolve of waiters ?? []) resolve()
  }

  remove(session: ConnectorSession): void {
    const { connectionId } = session
    const sessions = this.sessions.get(connectionId)
    if (!sessions?.includes(session)) return
    this.count -= 1
    const rest = sessions.filter((candidate) => candidate !== session)
    if (rest.length > 0) {
      this.sessions.set(connectionId, rest)
      return
    }
    this.sessions.delete(connectionId)
    this.lostAt.set(connectionId, Date.now())
  }

  /** A new Redis connection over the newest socket with room, or null. */
  openStream(connectionId: string): TunnelStream | null {
    const withRoom = this.sessions.get(connectionId)?.filter(({ hasRoom }) => hasRoom)
    const session = withRoom?.at(-1)
    return session && !this.budget.isPaused(session.owner) ? session.openStream() : null
  }

  /** Why there is no stream. */
  refusal(connectionId: string): ConnectorError {
    const session = this.sessions.get(connectionId)?.[0]
    if (!session) return offlineError()
    return this.budget.isPaused(session.owner) ? pausedError() : busyError()
  }

  /** Resolves once the connector is here. Waits only when there is reason to expect it. */
  async waitUntilOnline(connectionId: string): Promise<void> {
    if (this.isOnline(connectionId)) return
    const now = Date.now()
    const lostAt = this.lostAt.get(connectionId)
    const expected =
      (now < this.expectAllUntil && !this.missing.has(connectionId)) ||
      (lostAt !== undefined && now - lostAt < this.limits.graceMs)
    if (!expected || this.waiting >= this.limits.waiters) throw offlineError()

    const waiters = this.waiters.get(connectionId) ?? new Set()
    this.waiters.set(connectionId, waiters)
    this.waiting += 1
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(online)
          this.lostAt.delete(connectionId)
          if (Date.now() < this.expectAllUntil) this.missing.add(connectionId)
          if (waiters.size === 0 && this.waiters.get(connectionId) === waiters) {
            this.waiters.delete(connectionId)
          }
          reject(offlineError())
        }, this.limits.waitMs)
        const online = () => {
          clearTimeout(timer)
          resolve()
        }
        waiters.add(online)
      })
    } finally {
      this.waiting -= 1
    }
  }

  /**
   * The token changed or the connection may no longer be used: end its sockets here at once and let
   * other instances know. A connector with a valid token comes back by itself.
   */
  revoke(connectionId: string, code: number = SocketClose.ConnectionUnavailable): void {
    this.changes += 1
    this.disconnect(connectionId, code)
    this.lostAt.delete(connectionId)
    this.changeListener?.()
  }

  disconnect(connectionId: string, code: number): void {
    for (const session of this.sessions.get(connectionId) ?? []) {
      this.remove(session)
      session.close(code)
    }
  }

  /** Runs on one shared timer, whatever the number of connectors. */
  sweep(now = Date.now()): void {
    for (const stream of [...this.budget.streams]) stream.checkStalled(now)
    for (const session of this.all()) session.trackQueued()
    this.budget.enforceUnsent()
    this.budget.sweep(now)
    for (const [connectionId, at] of this.lostAt) {
      if (now - at >= this.limits.graceMs) this.lostAt.delete(connectionId)
    }
    if (now >= this.expectAllUntil) this.missing.clear()
  }
}

export const connectorHub = new ConnectorHub()
