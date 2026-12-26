import {
  type AlertDestination,
  type AlertEvent,
  type AlertRule,
  alertDeliveryRepository,
  alertDestinationRepository,
  alertEventRepository,
} from '@durabull/dal'
import { getSavedWebhookDeliveryTarget } from '../alert-webhook-channels'
import type { PagerDutySummary } from './event'

/** Failed jobs that page one by one, per rule, destination and poll. The rest share one page. */
export const PAGERDUTY_MAX_JOB_PAGES = 5

type Channel = { type?: unknown; destinationId?: unknown; addedAt?: unknown }

interface PagerDutyRoute {
  destination: AlertDestination
  /** Jobs that failed earlier do not page. */
  since: number
  reasonBefore: string
}

interface HeldPage {
  event: AlertEvent
  /** Older failed jobs were not looked at. */
  mayHaveMore: boolean
  onQueued: (event: AlertEvent) => Promise<void>
}

/**
 * Decides which failed jobs of a poll page someone. A failed-job rule opens an alert for every
 * failed job, up to hundreds at once on a queue with history. That is a list to work through in
 * Durabull or Linear, but in PagerDuty each one rings a phone.
 */
export class PagerDutyJobPages {
  private readonly routes = new Map<string, Promise<PagerDutyRoute[]>>()
  private readonly groups = new Map<
    string,
    { destination: AlertDestination; paged: number; held: HeldPage[] }
  >()

  /** The rule's channels without PagerDuty: those are none of this class's business. */
  async otherChannels<T>(rule: AlertRule, channels: T[]): Promise<T[]> {
    const ids = new Set((await this.routesOf(rule)).map((route) => route.destination.id))
    if (ids.size === 0) return channels
    return channels.filter((channel) => !ids.has(String((channel as Channel).destinationId)))
  }

  /**
   * Queues the alert's pages, or records why there are none. True if a page is held for the
   * summary; `onQueued` then runs once `finish` has queued it.
   */
  async add(
    rule: AlertRule,
    event: AlertEvent,
    options: { isNew: boolean; mayHaveMore?: boolean; onQueued?: HeldPage['onQueued'] }
  ): Promise<boolean> {
    let isHeld = false
    for (const { destination, since, reasonBefore } of await this.routesOf(rule)) {
      const target = getSavedWebhookDeliveryTarget(destination.id)
      if (
        !options.isNew &&
        (await alertDeliveryRepository.findByEventAndTarget(event.id, 'destination', target))
      ) {
        continue
      }
      if (event.firedAt.getTime() < since) {
        await alertDeliveryRepository.writePagerDutyDeliveries([
          pageRow(event, destination, { leftOutReason: reasonBefore }),
        ])
        continue
      }
      const key = `${rule.id}:${destination.id}`
      const group = this.groups.get(key) ?? { destination, paged: 0, held: [] }
      this.groups.set(key, group)
      if (group.paged < PAGERDUTY_MAX_JOB_PAGES) {
        group.paged += 1
        await alertDeliveryRepository.writePagerDutyDeliveries([pageRow(event, destination)])
        continue
      }
      isHeld = true
      group.held.push({
        event,
        mayHaveMore: options.mayHaveMore ?? false,
        onQueued: options.onQueued ?? (async () => {}),
      })
    }
    return isHeld
  }

  /** Queues the summaries and returns their alerts, ready to be delivered. */
  async finish(): Promise<AlertEvent[]> {
    const ready: AlertEvent[] = []
    const queued = new Map<string, HeldPage>()
    for (const { destination, held } of this.groups.values()) {
      const firing = await alertEventRepository.findStillFiring(
        held.map((page) => page.event.id),
        destination.organizationId
      )
      const isFiring = new Set(firing.map((event) => event.id))
      const events = held.flatMap(({ event }) => (isFiring.has(event.id) ? event : []))
      const [first] = events
      for (const page of held) queued.set(page.event.id, page)
      if (!first) continue

      await alertDeliveryRepository.writePagerDutyDeliveries(
        summaryRows(
          destination,
          events,
          held.some((page) => page.mayHaveMore)
        )
      )
      ready.push(first)
    }
    this.groups.clear()
    for (const { event, onQueued } of queued.values()) await onQueued(event)
    return ready
  }

  private routesOf(rule: AlertRule): Promise<PagerDutyRoute[]> {
    const known = this.routes.get(rule.id) ?? loadRoutes(rule)
    this.routes.set(rule.id, known)
    return known
  }
}

/**
 * Whether a failed job should have paged but has no record of it. Its pages are stored after the
 * other channels' deliveries, a summary even after the whole poll, and the process can end before.
 */
export async function isPageMissing(rule: AlertRule, event: AlertEvent): Promise<boolean> {
  if (rule.type !== 'job_failed') return false
  for (const { destination, since } of await loadRoutes(rule)) {
    if (event.firedAt.getTime() < since) continue
    const target = getSavedWebhookDeliveryTarget(destination.id)
    if (!(await alertDeliveryRepository.findByEventAndTarget(event.id, 'destination', target))) {
      return true
    }
  }
  return false
}

/** Why an alert in a summary has no page of its own. `carrier` is the alert that has the page. */
export function summaryReason(
  summary: Pick<PagerDutySummary, 'count' | 'atLeast'>,
  carrier: Pick<AlertEvent, 'summary'>
): string {
  const count = `${summary.atLeast ? 'at least ' : ''}${summary.count}`
  // The quoted summary often ends with a full stop of its own.
  const name = carrier.summary.slice(0, 100).replace(/[\s.]+$/, '')
  return `Not paged on its own: many jobs failed at once, so this one belongs to one summary page for ${count} failed jobs. That page is listed under the alert "${name}".`
}

/** One page for several failed jobs, listed under the first. The others say where it is. */
function summaryRows(
  destination: AlertDestination,
  events: AlertEvent[],
  atLeast: boolean
): ReturnType<typeof pageRow>[] {
  const [first, ...rest] = events
  if (!first) return []
  const summary: PagerDutySummary = {
    count: events.length,
    atLeast,
    queues: [...new Set(events.map((event) => event.queueName))],
    eventIds: rest.map((event) => event.id),
  }
  return [
    pageRow(first, destination, rest.length > 0 ? { pagerDutySummary: summary } : {}),
    ...rest.map((event) =>
      pageRow(event, destination, {
        pagerDutySummaryEventId: first.id,
        leftOutReason: summaryReason(summary, first),
      })
    ),
  ]
}

async function loadRoutes(rule: AlertRule): Promise<PagerDutyRoute[]> {
  const channels = (Array.isArray(rule.notificationChannels) ? rule.notificationChannels : [])
    .map((channel) => channel as Channel)
    .filter((channel) => channel.type === 'destination')
  const destinations = await alertDestinationRepository.listByIds(
    channels.map((channel) => String(channel.destinationId)),
    rule.organizationId
  )
  return destinations
    .filter((destination) => destination.type === 'pagerduty')
    .map((destination) => {
      const channel = channels.find((item) => item.destinationId === destination.id)
      const addedAt = Math.max(
        Date.parse(String(channel?.addedAt ?? '')) || 0,
        destination.createdAt.getTime()
      )
      const ruleCreatedAt = rule.createdAt.getTime()
      return {
        destination,
        since: Math.max(addedAt, ruleCreatedAt),
        reasonBefore:
          addedAt > ruleCreatedAt
            ? 'Not paged: this job failed before PagerDuty was added to this rule.'
            : 'Not paged: this job failed before this alert rule was created.',
      }
    })
}

function pageRow(
  event: AlertEvent,
  destination: AlertDestination,
  options: { leftOutReason?: string } & Record<string, unknown> = {}
) {
  const { leftOutReason, ...metadata } = options
  return {
    alertEventId: event.id,
    organizationId: event.organizationId,
    target: getSavedWebhookDeliveryTarget(destination.id),
    leftOutReason,
    providerMetadata: {
      type: 'destination',
      destinationId: destination.id,
      resolvedType: 'pagerduty',
      destinationName: destination.name,
      ...(leftOutReason ? { pagerDutyState: 'left_out' } : {}),
      ...metadata,
    },
  }
}

/**
 * Remembers when a PagerDuty destination was added to an existing rule. `next` and `previous` are
 * the rule's channels after and before the edit; the date never comes from the client.
 */
export async function stampPagerDutyChannels<T extends { type: string }>(
  next: T[],
  previous: unknown[],
  organizationId: string
): Promise<T[]> {
  const before = new Map(
    previous.map((channel) => [(channel as Channel).destinationId, channel as Channel])
  )
  const added = next.filter((channel) => channel.type === 'destination')
  const destinations = await alertDestinationRepository.listByIds(
    added.map((channel) => String((channel as Channel).destinationId)),
    organizationId
  )
  const pagerDutyIds = new Set<unknown>(
    destinations.filter((item) => item.type === 'pagerduty').map((item) => item.id)
  )
  return next.map((channel) => {
    const { destinationId } = channel as Channel
    if (channel.type !== 'destination' || !pagerDutyIds.has(destinationId)) return channel
    const known = before.get(destinationId)
    const addedAt = known ? known.addedAt : new Date().toISOString()
    return addedAt === undefined ? channel : { ...channel, addedAt }
  })
}
