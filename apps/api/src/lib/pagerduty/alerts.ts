import { randomUUID } from 'node:crypto'
import {
  type AlertDelivery,
  type AlertDestination,
  type AlertEvent,
  alertDeliveryRepository,
  alertDestinationRepository,
  alertEventRepository,
  decryptSecret,
  isPagerDutyRegion,
} from '@durabull/dal'
import { PagerDutyApiError, type PagerDutyTarget, sendPagerDutyEvent } from './client'
import {
  buildPagerDutyTestTrigger,
  buildPagerDutyTrigger,
  type PagerDutySummary,
  pagerDutyDedupKey,
} from './event'
import { summaryRows } from './pages'

const DELIVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const TEST_TIMEOUT_MS = 5_000
const TEST_RESOLVE_ATTEMPTS = 3
const TEST_RESOLVE_RETRY_MS = 1_000

/** Set when an alert is resolved while its page is still waiting, see `collectLinearIssueRefs`. */
export const RESOLVED_BEFORE_DELIVERY = 'Alert incident resolved before delivery.'

/**
 * What a delivery remembers about PagerDuty, in `providerMetadata.pagerDutyState`:
 * - `open`: PagerDuty was asked to open an incident (and may have, even if the request failed)
 * - `not_triggered`: PagerDuty refused it, so there is nothing to close
 * - `left_out`: not sent on purpose, see pages.ts
 * - `resolved` / `resolve_failed`: how closing it ended
 */
type PagerDutyState = 'open' | 'not_triggered' | 'left_out' | 'resolved' | 'resolve_failed'

/**
 * A key and region that may hold an incident of this alert. PagerDuty drops a `resolve` sent with
 * any other key, and by then the destination may have been edited or deleted. Changing the key
 * between two unclear attempts can leave several.
 *
 * The list is stored as `encryptedSigningSecret`, the field of webhook secrets: every release,
 * also the one a rollback returns to, removes that field from API responses.
 */
interface OpenIncident {
  key: string
  region: string
  /** The attempt that asked for it last. Only that attempt may take it back. */
  attempt: string
}

type Metadata = Record<string, unknown>

function metadataOf(delivery: AlertDelivery): Metadata {
  return delivery.providerMetadata ?? {}
}

function openIncidents(metadata: Metadata): OpenIncident[] {
  return Array.isArray(metadata.encryptedSigningSecret) ? metadata.encryptedSigningSecret : []
}

function withIncidents(
  metadata: Metadata,
  incidents: OpenIncident[],
  stateWhenNone: Exclude<PagerDutyState, 'open'>
): Metadata {
  const { encryptedSigningSecret: _incidents, ...rest } = metadata
  return incidents.length > 0
    ? { ...rest, encryptedSigningSecret: incidents, pagerDutyState: 'open' }
    : { ...rest, pagerDutyState: stateWhenNone }
}

function summaryOf(metadata: Metadata): PagerDutySummary | undefined {
  return metadata.pagerDutySummary as PagerDutySummary | undefined
}

function readTarget(encryptedKey: unknown, region: unknown): PagerDutyTarget {
  if (typeof encryptedKey !== 'string' || !isPagerDutyRegion(region)) {
    throw new PagerDutyApiError('This PagerDuty destination has no integration key or region.', {
      retryable: false,
    })
  }
  try {
    return { routingKey: decryptSecret(encryptedKey), region }
  } catch {
    throw new PagerDutyApiError(
      'The PagerDuty integration key could not be decrypted. Enter it again.',
      { retryable: false }
    )
  }
}

function destinationTarget(destination: AlertDestination): PagerDutyTarget {
  return readTarget(
    destination.encryptedSigningSecret,
    (destination.config as { region?: unknown } | null)?.region
  )
}

/** Encrypting a key twice gives two values, so compare what is inside. */
function isAt(incident: OpenIncident, target: PagerDutyTarget): boolean {
  if (incident.region !== target.region) return false
  try {
    return decryptSecret(incident.key) === target.routingKey
  } catch {
    return false
  }
}

/** Pages are given up after a while, counted from the last time someone pressed Retry. */
function isTooOld(delivery: AlertDelivery): boolean {
  const retriedAt = Date.parse(String(metadataOf(delivery).pagerDutyRetriedAt ?? '')) || 0
  return Date.now() - Math.max(delivery.createdAt.getTime(), retriedAt) >= DELIVERY_MAX_AGE_MS
}

export async function sendPagerDutyDestinationAlert(input: {
  delivery: AlertDelivery
  event: AlertEvent
  destination: AlertDestination
  ruleName: string
  connectionName: string
  organizationSlug: string | null
  requireClaimedAt: (delivery: AlertDelivery) => Date
}): Promise<void> {
  const { delivery, destination, event } = input
  if (isTooOld(delivery)) {
    throw new PagerDutyApiError('PagerDuty delivery abandoned after 7 days of failed attempts.', {
      retryable: false,
    })
  }
  const target = destinationTarget(destination)
  const claimedAt = input.requireClaimedAt(delivery)
  const incident: OpenIncident = {
    key: destination.encryptedSigningSecret ?? '',
    region: target.region,
    attempt: randomUUID(),
  }

  // Written before the request: if this process dies or the answer gets lost, resolving the alert
  // still knows there may be an incident to close.
  let mayAlreadyBeOpen = false
  const recorded = await alertDeliveryRepository.recordAttempt(
    delivery.id,
    claimedAt,
    (current) => {
      const elsewhere = openIncidents(current).filter((other) => !isAt(other, target))
      mayAlreadyBeOpen = elsewhere.length < openIncidents(current).length
      const known = { ...current, resolvedType: 'pagerduty', destinationName: destination.name }
      return withIncidents(known, [...elsewhere, incident], 'not_triggered')
    }
  )
  if (!recorded) throw new PagerDutyApiError(RESOLVED_BEFORE_DELIVERY, { retryable: false })
  delivery.providerMetadata = recorded

  // This attempt may have opened an incident after it was closed, or after someone pressed Retry
  // and that attempt ended first. Whatever happened meanwhile, have it closed with the alert.
  const keepOpen = async () => {
    await alertDeliveryRepository.updateProviderMetadata(delivery.id, (current) =>
      openIncidents(current).some((other) => isAt(other, target))
        ? current
        : withIncidents(current, [...openIncidents(current), incident], 'not_triggered')
    )
    await alertDeliveryRepository.rearmPagerDutyResolution(event.id)
  }

  let result: Awaited<ReturnType<typeof sendPagerDutyEvent>>
  try {
    result = await sendPagerDutyEvent(
      target,
      buildPagerDutyTrigger({ ...input, summary: summaryOf(recorded) })
    )
  } catch (error) {
    if (!(error instanceof PagerDutyApiError)) throw error
    if (error.ambiguous) await keepOpen()
    else if (!mayAlreadyBeOpen) {
      const updated = await alertDeliveryRepository.updateProviderMetadata(
        delivery.id,
        (current) => {
          const others = openIncidents(current).filter((o) => o.attempt !== incident.attempt)
          return others.length === openIncidents(current).length
            ? current
            : withIncidents(current, others, 'not_triggered')
        }
      )
      if (updated) delivery.providerMetadata = updated
    }
    throw error
  }

  const marked = await alertDeliveryRepository.markDelivered(
    delivery.id,
    {
      externalIdentifier: pagerDutyDedupKey(event.id),
      providerMetadata: { ...recorded, httpStatus: result.httpStatus },
    },
    claimedAt
  )
  if (!marked) {
    await keepOpen()
    throw new PagerDutyApiError('Alert delivery claim was lost before it could be completed.', {
      retryable: false,
    })
  }
}

/** The one that asks for the longest wait. */
function laterFailure(
  a: PagerDutyApiError | null,
  b: PagerDutyApiError | null
): PagerDutyApiError | null {
  if (!a || !b) return a ?? b
  return (b.rateLimitResetAt?.getTime() ?? 0) > (a.rateLimitResetAt?.getTime() ?? 0) ? b : a
}

/**
 * Closes the PagerDuty incidents of a resolved alert. Runs from the durable resolution outbox
 * (alert-resolution.ts) and looks at nothing but the deliveries, so it also works after the rule
 * or destination was edited, disabled, deleted or paused, and after the plan stopped including
 * PagerDuty. Returns the error to retry for; other failures end up in the delivery history.
 */
export async function resolvePagerDutyIncidents(
  event: Pick<AlertEvent, 'id' | 'organizationId' | 'alertRuleId' | 'context'>,
  options: { lastAttempt: boolean }
): Promise<PagerDutyApiError | null> {
  let failure: PagerDutyApiError | null = null
  const close = async (delivery: AlertDelivery) => {
    failure = laterFailure(failure, await closeIncidents(delivery, event.alertRuleId, options))
  }
  for (const delivery of await alertDeliveryRepository.listByEvent(event.id)) {
    await handSummaryOn(event, delivery)
    await close(delivery)

    // The last alert of a summary to be resolved closes it.
    const { pagerDutySummaryEventId: summaryEventId } = metadataOf(delivery)
    if (typeof summaryEventId !== 'string') continue
    const summary = await alertDeliveryRepository.findByEventAndTarget(
      summaryEventId,
      delivery.channelType,
      delivery.target
    )
    if (summary) await close(summary)
  }

  // The same for the alert whose message announced this one, see alert-announcements.ts.
  const { announcedWith } = (event.context ?? {}) as { announcedWith?: unknown }
  if (typeof announcedWith === 'string') {
    for (const delivery of await alertDeliveryRepository.listByEvent(announcedWith)) {
      if (delivery.organizationId === event.organizationId) await close(delivery)
    }
  }
  return failure
}

/** Never sent, and now never will be, because its own alert was resolved. */
function wasOvertaken(delivery: AlertDelivery): boolean {
  if (delivery.status === 'pending') return true
  return (
    delivery.status === 'failed' &&
    (delivery.nextRetryAt !== null || delivery.lastError === RESOLVED_BEFORE_DELIVERY)
  )
}

/** A page for several alerts must not be lost because the one that carries it was resolved. */
async function handSummaryOn(
  event: Pick<AlertEvent, 'id' | 'organizationId' | 'alertRuleId' | 'context'>,
  delivery: AlertDelivery
): Promise<void> {
  if (!wasOvertaken(delivery)) return
  const summary = summaryOf(metadataOf(delivery))
  if (!summary) {
    if ((event.context as Metadata | null)?.alsoFiredFor) await pageForAnnounced(event, delivery)
    return
  }
  const firing = await alertEventRepository.findStillFiring(
    summary.eventIds,
    delivery.organizationId
  )
  while (firing.length > 0) {
    const queues = [...new Set(firing.map((event) => event.queueName))]
    const next = firing.shift()
    if (!next) return
    const coveredEventIds = firing.map((event) => event.id)
    const moved = await alertDeliveryRepository.movePagerDutySummary({
      fromId: delivery.id,
      toEventId: next.id,
      target: delivery.target,
      summary:
        firing.length > 0
          ? {
              count: firing.length + 1,
              atLeast: summary.atLeast,
              queues,
              eventIds: coveredEventIds,
            }
          : null,
      coveredEventIds,
    })
    if (!moved) continue
    // What an unclear attempt may have opened for the old summary is now closed on its own.
    const { pagerDutySummary: _moved, ...rest } = metadataOf(delivery)
    delivery.providerMetadata = rest
    return
  }
}

/**
 * Other channels had the message of `carrier`, so nobody will announce the alerts in it again
 * (see `releaseAnnouncedWith`), but PagerDuty never got it. Page for those that still fire.
 */
async function pageForAnnounced(
  carrier: Pick<AlertEvent, 'id' | 'organizationId' | 'alertRuleId'>,
  delivery: AlertDelivery
): Promise<void> {
  const { destinationId } = metadataOf(delivery)
  if (delivery.channelType !== 'destination' || typeof destinationId !== 'string') return
  const destination = await alertDestinationRepository.findById(
    destinationId,
    delivery.organizationId
  )
  if (destination?.type !== 'pagerduty') return
  const firing = await alertEventRepository.findFiringAnnouncedWith(carrier)
  const [first] = firing
  if (!first) return
  await alertDeliveryRepository.writePagerDutyDeliveries(summaryRows(destination, firing, false))
  // If it was resolved in the meantime, its own cleanup hands the page on.
  await alertDeliveryRepository.rearmPagerDutyResolution(first.id)
}

async function closeIncidents(
  delivery: AlertDelivery,
  alertRuleId: string,
  options: { lastAttempt: boolean }
): Promise<PagerDutyApiError | null> {
  const metadata = metadataOf(delivery)
  const incidents = openIncidents(metadata)
  if (incidents.length === 0) return null
  // Closing it while an alert it stands for still fires would be a false all-clear.
  const { alertEventId: id, organizationId } = delivery
  const firing = await alertEventRepository.findStillFiring(
    [id, ...(summaryOf(metadata)?.eventIds ?? [])],
    organizationId
  )
  if (firing.length > 0) return null
  const announced = { id, alertRuleId, organizationId }
  if ((await alertEventRepository.findFiringAnnouncedWith(announced, 1)).length > 0) return null

  let failure: PagerDutyApiError | null = null
  for (const incident of incidents) {
    let resolveError: string | null = null
    try {
      await sendPagerDutyEvent(readTarget(incident.key, incident.region), {
        event_action: 'resolve',
        dedup_key: pagerDutyDedupKey(delivery.alertEventId),
      })
    } catch (error) {
      if (!(error instanceof PagerDutyApiError)) throw error
      if (error.retryable && !options.lastAttempt) {
        failure = laterFailure(failure, error)
        continue
      }
      resolveError = error.message
      console.error('[pagerduty] Could not close an incident:', {
        alertEventId: delivery.alertEventId,
        deliveryId: delivery.id,
        httpStatus: error.httpStatus,
      })
    }
    await alertDeliveryRepository.updateProviderMetadata(delivery.id, (current) => {
      const noted = resolveError ? { ...current, pagerDutyResolveError: resolveError } : current
      return withIncidents(
        noted,
        openIncidents(current).filter((other) => other.attempt !== incident.attempt),
        'pagerDutyResolveError' in noted ? 'resolve_failed' : 'resolved'
      )
    })
  }
  return failure
}

/** Opens a test incident and closes it again, so nobody stays paged. */
export async function sendPagerDutyTest(
  destination: AlertDestination,
  settingsUrl: string
): Promise<{ httpStatus: number; durationMs: number }> {
  const target = destinationTarget(destination)
  const dedupKey = `durabull-test-${randomUUID()}`
  const options = { timeoutMs: TEST_TIMEOUT_MS }
  const closeTest = async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await sendPagerDutyEvent(target, { event_action: 'resolve', dedup_key: dedupKey }, options)
        return
      } catch (error) {
        const retryable = error instanceof PagerDutyApiError && error.retryable
        if (!retryable || attempt >= TEST_RESOLVE_ATTEMPTS) {
          throw new PagerDutyApiError(
            'Durabull could not confirm that the test incident was closed. Check PagerDuty and resolve it there if it is open.',
            { retryable: true }
          )
        }
        await new Promise((resolve) => setTimeout(resolve, TEST_RESOLVE_RETRY_MS))
      }
    }
  }

  let result: Awaited<ReturnType<typeof sendPagerDutyEvent>>
  try {
    result = await sendPagerDutyEvent(
      target,
      buildPagerDutyTestTrigger({ dedupKey, destinationName: destination.name, settingsUrl }),
      options
    )
  } catch (error) {
    // The test may have opened an incident before the answer got lost.
    if (error instanceof PagerDutyApiError && error.ambiguous) await closeTest()
    throw error
  }
  await closeTest()
  return result
}
