import {
  connectionOutageRepository,
  type OutageSuspension,
  type UnreachableConnection,
} from '@durabull/dal'
import { isEmailConfigured, sendConnectionUnreachableEmail } from '@durabull/email'
import { env } from '@durabull/env'
import { recordActivity } from '../activity/recorder'
import { servedDemoConnectionIds } from '../demo/registry'
import { backgroundFence, mayContinueBackgroundWork } from './background-tasks'
import { suspendAfterDays } from './connection-outage-state'
import { closeRedisConnection, hasOpenRedisClient, RedisUnavailableError } from './redis'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** Long enough that maintenance, a failover or an expired certificate can pass without an email. */
export const WARN_AFTER_MS = DAY_MS
/**
 * With this many connections polled and not one reached, the network of this server is the likelier
 * cause, and nobody should get an email about it.
 */
const OWN_OUTAGE_MIN_CONNECTIONS = 5
/** The rest follows with the next polls, so that alert emails always find room at the provider. */
const EMAILS_PER_RUN = 5
const PAUSE_BETWEEN_EMAILS_MS = 1_000
/** The provider takes at most 50 addresses per email. */
const MAX_RECIPIENTS = 50
const PAUSE_AFTER_RATE_LIMIT_MS = 10 * MINUTE_MS
const PAUSE_AFTER_FAILURE_MS = HOUR_MS
/** An address the provider keeps refusing must not keep a dead connection polled forever. */
const GIVE_UP_EMAIL_AFTER_MS = 3 * DAY_MS

/** What the polls saw since the last cycle. True once a connection answered in any way. */
let observations = new Map<string, boolean>()

/** What answered since the current suspension run began, which may be too late for its query. */
let reachedMeanwhile: Set<string> | null = null

/**
 * The store of a demo account runs next to this process and answers without a network. Counting it
 * would hide that this server reaches none of its customers.
 */
function needsNoNetwork(connectionId: string): boolean {
  return servedDemoConnectionIds().includes(connectionId)
}

export function noteReached(connectionId: string): void {
  if (needsNoNetwork(connectionId)) return
  reachedMeanwhile?.add(connectionId)
  observations.set(connectionId, true)
}

/** Call with whatever a poll failed with. Only a failure to connect counts, not a slow answer. */
export function noteUnreachable(connectionId: string, error: unknown): void {
  if (!(error instanceof RedisUnavailableError) || needsNoNetwork(connectionId)) return
  // A connector without room, or a Redis that refuses one more client, is there.
  if (error.problem === 'connector_busy' || error.problem === 'connector_limit') return
  if (/max number of clients/i.test(error.message)) return
  if (hasOpenRedisClient(connectionId)) return
  if (!observations.has(connectionId)) observations.set(connectionId, false)
}

/** Writes down what the polls saw. Returns false when it says nothing about the connections. */
export async function recordObservations(now = new Date()): Promise<boolean> {
  const seen = observations
  observations = new Map()
  if (suspendAfterDays() === 0 || seen.size === 0 || !mayContinueBackgroundWork()) return false

  const reached = [...seen].filter(([, answered]) => answered).map(([id]) => id)
  const unreachable = [...seen].filter(([, answered]) => !answered).map(([id]) => id)
  if (reached.length === 0 && unreachable.length >= OWN_OUTAGE_MIN_CONNECTIONS) {
    console.warn(
      `[connection-outages] None of ${unreachable.length} connections could be reached; not counted, because the network of this server may be the cause`
    )
    return false
  }
  await connectionOutageRepository.recordReached(reached)
  await connectionOutageRepository.recordUnreachable(unreachable, now)
  return true
}

let emailsPausedUntil = 0
/** One organization's bad address must not hold up the emails to the others. */
let organizationsPausedUntil = new Map<string, number>()
let inFlight = false

export interface OutageRunOptions {
  now?: Date
  pauseMs?: number
  send?: typeof sendConnectionUnreachableEmail
}

/** Tells people about connections that stay down, and suspends those they were told about before. */
export async function escalateOutages(options: OutageRunOptions = {}): Promise<void> {
  const days = suspendAfterDays()
  if (inFlight || days === 0 || !mayContinueBackgroundWork()) return
  inFlight = true
  try {
    const now = options.now ?? new Date()
    await suspendDue(now, days)
    await warn(now, days, options)
  } catch (error) {
    // Database errors can quote parameters, so only their kind is logged.
    console.error(
      '[connection-outages] Failed:',
      error instanceof Error ? error.name : 'unknown error'
    )
  } finally {
    inFlight = false
  }
}

async function suspendDue(now: Date, days: number): Promise<void> {
  const reached = new Set([...observations].filter(([, answered]) => answered).map(([id]) => id))
  reachedMeanwhile = reached
  let suspended: OutageSuspension[]
  try {
    suspended = await connectionOutageRepository.suspendDue(
      new Date(now.getTime() - days * DAY_MS),
      now,
      backgroundFence()
    )
  } finally {
    reachedMeanwhile = null
  }
  const back = suspended.filter(({ id }) => reached.has(id)).map(({ id }) => id)
  await connectionOutageRepository.undoSuspension(back, now)
  for (const { id, name, organizationId } of suspended) {
    if (back.includes(id)) continue
    closeRedisConnection(id)
    console.log(`[connection-outages] Suspended ${id}: unreachable for more than ${days} days`)
    recordActivity({
      organizationId,
      source: 'system',
      actor: null,
      action: 'connection.suspended',
      connectionId: id,
      connectionName: name,
    })
  }
}

async function warn(now: Date, days: number, options: OutageRunOptions): Promise<void> {
  if (now.getTime() < emailsPausedUntil) return
  const { pauseMs = PAUSE_BETWEEN_EMAILS_MS, send = sendConnectionUnreachableEmail } = options
  const due = await connectionOutageRepository.findToWarn(
    new Date(now.getTime() - WARN_AFTER_MS),
    now
  )
  const byOrganization = new Map<string, UnreachableConnection[]>()
  for (const connection of due) {
    const list = byOrganization.get(connection.organizationId) ?? []
    list.push(connection)
    byOrganization.set(connection.organizationId, list)
  }

  organizationsPausedUntil = new Map(
    [...organizationsPausedUntil].filter(([, until]) => now.getTime() < until)
  )
  let emails = 0
  for (const [organizationId, connections] of byOrganization) {
    if (emails >= EMAILS_PER_RUN || !mayContinueBackgroundWork()) return
    if (organizationsPausedUntil.has(organizationId)) continue
    const to = isEmailConfigured()
      ? await connectionOutageRepository.listRecipients(organizationId, MAX_RECIPIENTS)
      : []
    if (to.length > 0) {
      if (emails > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
      // Another process may have taken over meanwhile, and would send the same email.
      if (!mayContinueBackgroundWork()) return
      emails += 1
      // Until the email is written down as sent, so that a database error cannot repeat it at once.
      organizationsPausedUntil.set(organizationId, now.getTime() + PAUSE_AFTER_FAILURE_MS)
      const [{ organizationName, organizationSlug }] = connections
      const outcome = await send({
        to,
        organizationName,
        connections: connections.map(({ name, environment, since }) => ({
          name,
          environment: environment ?? 'development',
          since,
        })),
        suspendsAt: new Date(now.getTime() + days * DAY_MS),
        suspendAfterDays: days,
        settingsUrl: `${env.APP_BASE_URL.replace(/\/+$/, '')}/${organizationSlug}/settings/connections`,
      })
      if (outcome === 'rate_limited') {
        organizationsPausedUntil.delete(organizationId)
        emailsPausedUntil = now.getTime() + PAUSE_AFTER_RATE_LIMIT_MS
        return
      }
      // Nobody was told, so the time until the suspension does not start either.
      if (outcome === 'quota_exceeded') {
        emailsPausedUntil = now.getTime() + PAUSE_AFTER_FAILURE_MS
        return
      }
      const longest = Math.min(...connections.map(({ since }) => since.getTime()))
      if (outcome === 'failed' && now.getTime() - longest < GIVE_UP_EMAIL_AFTER_MS) continue
    }
    // Without anybody to write to, the app still shows the date.
    await connectionOutageRepository.markWarned(connections, now, backgroundFence())
    organizationsPausedUntil.delete(organizationId)
  }
}

export const __connectionOutageTestUtils = {
  reset: () => {
    observations = new Map()
    emailsPausedUntil = 0
    organizationsPausedUntil = new Map()
    inFlight = false
  },
}
