import packageJson from '../package.json'
import type { ConnectorConfig } from './config'
import { Link } from './link'
import type { Logger } from './log'
import {
  CONNECT_PATH,
  HEADER_AGENT_VERSION,
  HEADER_HAVE,
  HEADER_PROTOCOL,
  PROTOCOL_VERSION,
  SocketClose,
} from './protocol'
import { connectWebSocket, UpgradeRejectedError } from './websocket'

export const CONNECTOR_VERSION: string = packageJson.version

const MAX_LINKS = 4
/** Give up looking for an announced instance after this long; it is announced again if needed. */
const PEER_SEARCH_MS = 3 * 60_000

export interface ConnectorTimings {
  /** Full jitter between zero and this, doubled per failure. */
  retryBaseMs: number
  retryMaxMs: number
  /** After an answer that needs a person: bad token, disabled connection, old version. */
  refusedRetryMs: number
  peerRetryMs: number
  silenceLimitMs: number
  /** From the handshake until the server says which instance it is. */
  welcomeMs: number
}

const DEFAULT_TIMINGS: ConnectorTimings = {
  retryBaseMs: 2_000,
  retryMaxMs: 30_000,
  refusedRetryMs: 60_000,
  peerRetryMs: 5_000,
  silenceLimitMs: 90_000,
  welcomeMs: 15_000,
}

interface LinkState {
  link: Link | null
  /** Unknown until the welcome. */
  instance: string | null
  draining: boolean
}

/**
 * Keeps one socket to every running Durabull instance. Normally there is one; during a deploy the
 * old and the new release both need the tunnel.
 */
export class Connector {
  private readonly links = new Set<LinkState>()
  private wanted = new Set<string>()
  private searchUntil = 0
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private dialing = false
  private stopped = false
  private notBefore = 0
  private lastProblem = ''
  private readonly timings: ConnectorTimings

  constructor(
    private readonly config: ConnectorConfig,
    private readonly log: Logger,
    timings: Partial<ConnectorTimings> = {}
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings }
  }

  start(): void {
    this.schedule(0)
  }

  /** Closes every socket, so Durabull sees the connector go offline at once. */
  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    for (const { link } of this.links) link?.close()
  }

  get instances(): string[] {
    return [...this.links].flatMap(({ instance }) => (instance ? [instance] : []))
  }

  private get isServed(): boolean {
    return [...this.links].some(({ draining }) => !draining)
  }

  private get isSearching(): boolean {
    if (Date.now() > this.searchUntil || this.links.size >= MAX_LINKS) return false
    // One that has not said yet who it is may be the one that is missing.
    if ([...this.links].some(({ instance }) => instance === null)) return false
    const have = new Set(this.instances)
    return [...this.wanted].some((id) => !have.has(id))
  }

  /** Dial again if something is missing. Safe to call at any time. */
  private schedule(delayMs: number): void {
    if (this.stopped || this.dialing || this.timer) return
    if (this.isServed && !this.isSearching) return
    const wait = Math.max(delayMs, this.notBefore - Date.now())
    this.timer = setTimeout(() => {
      this.timer = null
      void this.dial()
    }, wait)
  }

  private async dial(): Promise<void> {
    if (this.stopped || (this.isServed && !this.isSearching)) return
    this.dialing = true
    let delay = 0
    try {
      const socket = await connectWebSocket({
        url: new URL(CONNECT_PATH, this.config.durabullUrl),
        proxy: this.config.proxy,
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          'User-Agent': `durabull-redis-connector/${CONNECTOR_VERSION}`,
          [HEADER_PROTOCOL]: String(PROTOCOL_VERSION),
          [HEADER_AGENT_VERSION]: CONNECTOR_VERSION,
          [HEADER_HAVE]: this.instances.join(','),
        },
      })
      const state: LinkState = { link: null, instance: null, draining: false }
      this.links.add(state)
      const deadline = setTimeout(() => {
        this.log.warn('Durabull accepted the connection but did not answer. Reconnecting.')
        state.link?.close()
      }, this.timings.welcomeMs)
      const link = new Link(
        socket,
        this.config.redis,
        this.log,
        {
          welcome: (instance) => {
            clearTimeout(deadline)
            state.instance = instance
            this.failures = 0
            this.lastProblem = ''
            this.log.info(
              this.links.size > 1
                ? 'Connected to a second Durabull instance. This is normal during an update.'
                : 'Connected to Durabull.'
            )
            this.schedule(0)
          },
          peers: (instances) => {
            this.wanted = new Set(instances)
            this.searchUntil = Date.now() + PEER_SEARCH_MS
            this.schedule(jitter(this.timings.peerRetryMs))
          },
          drain: () => {
            state.draining = true
            this.schedule(jitter(this.timings.retryBaseMs))
          },
          close: (code) => {
            clearTimeout(deadline)
            this.closed(state, code)
          },
        },
        this.timings.silenceLimitMs
      )
      state.link = link
      // stop() ran while the handshake was on its way.
      if (this.stopped) link.close()
    } catch (error) {
      delay = this.failed(error)
    } finally {
      this.dialing = false
      this.schedule(delay)
    }
  }

  private closed(state: LinkState, code: number): void {
    this.links.delete(state)
    if (this.stopped) return
    const why = closeMessage(code)
    if (this.isServed) this.log.info(`One of the connections to Durabull ended: ${why}`)
    else this.log.warn(`Disconnected from Durabull: ${why}`)
    if (code === SocketClose.TokenRevoked || code === SocketClose.ConnectionUnavailable) {
      this.waitAtLeast(jitter(this.timings.retryMaxMs))
    } else if (code === SocketClose.Replaced || code === SocketClose.Full) {
      this.waitAtLeast(this.refusedWait())
    }
    // The time of a retry that was planned before can be too early now.
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    // A socket that never got a welcome counts as a failure, or a crash loop would hammer.
    if (state.instance === null) this.failures += 1
    this.schedule(this.backoff())
  }

  private failed(error: unknown): number {
    const rejected = error instanceof UpgradeRejectedError ? error : null
    // Expected while looking for the other instance: the proxy picked one we already have.
    if (rejected?.code === 'already_connected' || (this.isServed && !rejected)) {
      return this.timings.peerRetryMs / 2 + jitter(this.timings.peerRetryMs)
    }
    this.failures += 1
    const message = rejected
      ? rejected.message
      : error instanceof Error
        ? ((error as { code?: string }).code ?? error.message)
        : 'unknown error'
    const text = `Cannot connect to Durabull: ${message}`
    if (text !== this.lastProblem) this.log.error(text)
    else this.log.debug(text)
    this.lastProblem = text

    if (rejected && [401, 403, 404, 426].includes(rejected.status)) {
      return this.waitAtLeast(this.refusedWait())
    }
    return this.waitAtLeast(rejected?.retryAfterMs ?? 0) + this.backoff()
  }

  /** Holds for every retry from now on, also when another connection closes in the meantime. */
  private waitAtLeast(ms: number): number {
    this.notBefore = Math.max(this.notBefore, Date.now() + ms)
    return ms
  }

  private refusedWait(): number {
    return this.timings.refusedRetryMs * (0.75 + Math.random() * 0.5)
  }

  private backoff(): number {
    const { retryBaseMs, retryMaxMs } = this.timings
    return jitter(Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(this.failures, 10)))
  }
}

function jitter(maxMs: number): number {
  return Math.random() * maxMs
}

function closeMessage(code: number): string {
  switch (code) {
    case SocketClose.Restart:
    case 1001:
      return 'Durabull is restarting.'
    case SocketClose.TokenRevoked:
      return 'the token was replaced or revoked.'
    case SocketClose.ConnectionUnavailable:
      return 'the connection was disabled, paused or deleted in Durabull.'
    case SocketClose.Replaced:
      return 'more than four connectors use this token. The oldest was replaced.'
    case SocketClose.ProtocolError:
      return 'Durabull received something it did not expect, possibly from Redis.'
    case SocketClose.Overloaded:
      return 'too much data was waiting.'
    case SocketClose.Full:
      return 'it has no room for more connectors right now. Trying again in about a minute.'
    default:
      return 'the network connection was lost.'
  }
}
