import { randomUUID } from 'node:crypto'
import {
  type AlertDelivery,
  type AlertDestination,
  type AlertEvent,
  alertDeliveryRepository,
  decryptSecret,
  isPagerDutyRegion,
} from '@durabull/dal'
import { PagerDutyApiError, type PagerDutyTarget, sendPagerDutyEvent } from './client'
import { buildPagerDutyTestTrigger, buildPagerDutyTrigger, pagerDutyDedupKey } from './event'

const DELIVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const TEST_TIMEOUT_MS = 5_000
const TEST_RESOLVE_ATTEMPTS = 3
const TEST_RESOLVE_RETRY_MS = 1_000

/**
 * What a delivery remembers about its PagerDuty incident, in `providerMetadata`:
 * - `open`: PagerDuty was asked to open one (and may have, even if the request failed)
 * - `not_triggered`: PagerDuty refused it, so there is nothing to close
 * - `resolved` / `resolve_failed`: how closing it ended
 *
 * An open incident keeps a copy of the encrypted key and region it was opened with: PagerDuty
 * drops a `resolve` sent with any other key, and by then the destination may have been edited or
 * deleted. The copy uses the field name of webhook secrets, which every release (also the one a
 * rollback returns to) removes from API responses.
 */
type PagerDutyState = 'open' | 'not_triggered' | 'resolved' | 'resolve_failed'

function metadataOf(delivery: AlertDelivery): Record<string, unknown> {
  return (delivery.providerMetadata ?? {}) as Record<string, unknown>
}

function closedMetadata(
  metadata: Record<string, unknown>,
  state: Exclude<PagerDutyState, 'open'>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  const { encryptedSigningSecret: _key, ...rest } = metadata
  return { ...rest, pagerDutyState: state, ...extra }
}

function readTarget(encryptedKey: unknown, region: unknown): PagerDutyTarget {
  if (typeof encryptedKey !== 'string' || !isPagerDutyRegion(region)) {
    throw new PagerDutyApiError('This PagerDuty destination has no integration key or region.', {
      retryable: false,
    })
  }
  try {
    return { region, routingKey: decryptSecret(encryptedKey) }
  } catch {
    throw new PagerDutyApiError(
      'The PagerDuty integration key could not be decrypted. Enter it again on the destination.',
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

const incidentTarget = (metadata: Record<string, unknown>) =>
  readTarget(metadata.encryptedSigningSecret, metadata.pagerDutyRegion)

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
  if (Date.now() - delivery.createdAt.getTime() >= DELIVERY_MAX_AGE_MS) {
    throw new PagerDutyApiError('PagerDuty delivery abandoned after 7 days of failed attempts.', {
      retryable: false,
    })
  }
  const target = destinationTarget(destination)
  const claimedAt = input.requireClaimedAt(delivery)
  const previous = metadataOf(delivery)
  const mayAlreadyBeOpen = previous.pagerDutyState === 'open'
  if (mayAlreadyBeOpen) await closeUnderPreviousKey(previous, target, event.id)

  const metadata: Record<string, unknown> = {
    ...previous,
    resolvedType: 'pagerduty',
    destinationName: destination.name,
    pagerDutyRegion: target.region,
    encryptedSigningSecret: destination.encryptedSigningSecret,
    pagerDutyState: 'open' satisfies PagerDutyState,
  }
  // Written before the request: if this process dies or the answer gets lost, resolving the alert
  // still knows there may be an incident to close.
  const recorded = await alertDeliveryRepository.recordAttempt(delivery.id, claimedAt, metadata)
  if (!recorded) {
    throw new PagerDutyApiError('Alert incident resolved before delivery.', { retryable: false })
  }
  delivery.providerMetadata = metadata

  let result: Awaited<ReturnType<typeof sendPagerDutyEvent>>
  try {
    result = await sendPagerDutyEvent(target, buildPagerDutyTrigger(input))
  } catch (error) {
    if (error instanceof PagerDutyApiError && !error.ambiguous && !mayAlreadyBeOpen) {
      delivery.providerMetadata = closedMetadata(metadata, 'not_triggered')
      await alertDeliveryRepository.updateProviderMetadata(delivery.id, delivery.providerMetadata)
    }
    throw error
  }

  const marked = await alertDeliveryRepository.markDelivered(
    delivery.id,
    {
      externalIdentifier: pagerDutyDedupKey(event.id),
      providerMetadata: { ...metadata, httpStatus: result.httpStatus },
    },
    claimedAt
  )
  if (!marked) {
    // Someone retried this delivery by hand meanwhile. If the alert was resolved in between,
    // this trigger may have come last, so have the incident closed once more.
    await alertDeliveryRepository.updateProviderMetadata(delivery.id, metadata)
    await alertDeliveryRepository.rearmPagerDutyResolutions({ alertEventId: event.id })
    throw new PagerDutyApiError('Alert delivery claim was lost before it could be completed.', {
      retryable: false,
    })
  }
}

/** An earlier attempt without a clear answer went to a key that has been replaced since. */
async function closeUnderPreviousKey(
  metadata: Record<string, unknown>,
  next: PagerDutyTarget,
  alertEventId: string
): Promise<void> {
  try {
    const previous = incidentTarget(metadata)
    if (previous.region === next.region && previous.routingKey === next.routingKey) return
    await sendResolve(previous, alertEventId)
  } catch (error) {
    // A key that no longer works must not stop the page to the new one.
    if (error instanceof PagerDutyApiError && !error.retryable) return
    throw error
  }
}

function sendResolve(target: PagerDutyTarget, alertEventId: string) {
  return sendPagerDutyEvent(target, {
    event_action: 'resolve',
    dedup_key: pagerDutyDedupKey(alertEventId),
  })
}

/**
 * Closes the PagerDuty incidents of a resolved alert. Runs from the durable resolution outbox
 * (alert-resolution.ts) and looks at nothing but the delivery, so it also works after the rule or
 * destination was edited, disabled, deleted or paused, and after the plan stopped including
 * PagerDuty. Returns the error to retry for; other failures end up in the delivery history.
 */
export async function resolvePagerDutyIncidents(
  event: Pick<AlertEvent, 'id'>,
  options: { lastAttempt: boolean }
): Promise<PagerDutyApiError | null> {
  let failure: PagerDutyApiError | null = null
  for (const delivery of await alertDeliveryRepository.listByEvent(event.id)) {
    const metadata = metadataOf(delivery)
    if (metadata.pagerDutyState !== ('open' satisfies PagerDutyState)) continue
    let outcome: Record<string, unknown>
    try {
      await sendResolve(incidentTarget(metadata), event.id)
      outcome = closedMetadata(metadata, 'resolved')
    } catch (error) {
      if (!(error instanceof PagerDutyApiError)) throw error
      if (error.retryable && !options.lastAttempt) {
        failure = error
        continue
      }
      outcome = closedMetadata(metadata, 'resolve_failed', { pagerDutyResolveError: error.message })
      console.error('[pagerduty] Could not close an incident:', {
        alertEventId: event.id,
        deliveryId: delivery.id,
        httpStatus: error.httpStatus,
      })
    }
    await alertDeliveryRepository.updateProviderMetadata(delivery.id, outcome)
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
