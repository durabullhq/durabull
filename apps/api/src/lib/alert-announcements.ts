import {
  ALSO_FIRED_FOR,
  type AlertEvent,
  type AlertRule,
  alertEventRepository,
  type RedisConnection,
} from '@durabull/dal'
import {
  buildDeliveryInputs,
  type NotificationChannel,
  processAlertDeliveries,
} from './alert-notifier'

/** Incidents of one rule that get their own message in one poll. */
const MAX_SINGLE_MESSAGES = 3
const MAX_NAMED_QUEUES = 10

const channelsOf = (rule: AlertRule) => (rule.notificationChannels ?? []) as NotificationChannel[]

/**
 * A rule for all queues can fire on dozens of them in the same poll. Every queue gets its
 * incident, but only the first few their own message; one more message covers the rest. An
 * incident left out by a crash is still unannounced, so the next poll takes care of it.
 */
export class AnnouncementLimit {
  private readonly single = new Map<string, number>()
  private readonly rest = new Map<string, { rule: AlertRule; events: AlertEvent[] }>()

  /**
   * False if the incident's message is left to `sendSummaries`. If the incident is `started`, so
   * that only a channel added since is missing, it waits for the next poll instead: the other
   * channels had their message and would get no summary.
   */
  admit(rule: AlertRule, event: AlertEvent, started = false): boolean {
    if (channelsOf(rule).length === 0) return true
    if (this.rest.get(rule.id)?.events.some(({ id }) => id === event.id)) return false
    const sent = this.single.get(rule.id) ?? 0
    if (sent < MAX_SINGLE_MESSAGES) {
      this.single.set(rule.id, sent + 1)
      return true
    }
    if (started) return false
    const group = this.rest.get(rule.id) ?? { rule, events: [] }
    group.events.push(event)
    this.rest.set(rule.id, group)
    return false
  }

  async sendSummaries(
    connection: Pick<RedisConnection, 'id' | 'name'>,
    onSent: (eventId: string) => Promise<void>
  ): Promise<void> {
    for (const { rule, events } of this.rest.values()) {
      try {
        const [first, ...others] = events
        if (!first) continue
        const carrier = await alertEventRepository.announceTogether(
          first,
          others.map((event) => event.id),
          describeTogether(
            first,
            others.map((event) => event.queueName)
          ),
          await buildDeliveryInputs(channelsOf(rule), first)
        )
        if (carrier) {
          await processAlertDeliveries(carrier, connection, rule.name, { background: true })
          await onSent(carrier.id)
        }
      } catch (error) {
        // One rule's trouble must not silence the others. The next poll or sweep tries again.
        console.error(`[alert-monitor] Summary for rule ${rule.id} failed:`, error)
      }
    }
  }
}

function describeTogether(
  first: AlertEvent,
  others: string[]
): { summary: string; context: Record<string, unknown> } {
  const context = (first.context ?? {}) as Record<string, unknown>
  if (others.length === 0) return { summary: first.summary, context }
  const named = others.slice(0, MAX_NAMED_QUEUES)
  const names = named.map((name) => (name.length > 60 ? `${name.slice(0, 59)}…` : name)).join(', ')
  const more = others.length - named.length
  return {
    summary: `${first.summary}${ALSO_FIRED_FOR}${others.length} other ${others.length === 1 ? 'queue' : 'queues'}: ${names}${more > 0 ? ` and ${more} more` : ''}. Their incidents are in Durabull; this one is only about ${first.queueName}.`,
    context: { alsoFiredFor: others.length, alsoFiredQueues: named, ...context },
  }
}

/**
 * Adds the names of the incident whose message announced an event, for people to follow. Null if
 * that incident has been deleted.
 */
export async function withAnnouncers<T extends { context: unknown }>(
  events: T[],
  organizationId: string
) {
  const announcerOf = (event: T) => {
    const id = (event.context as Record<string, unknown> | null)?.announcedWith
    return typeof id === 'string' ? id : null
  }
  const ids = new Set(events.flatMap((event) => announcerOf(event) ?? []))
  const names = await alertEventRepository.findNames([...ids], organizationId)
  return events.map((event) => {
    const id = announcerOf(event)
    return id === null
      ? event
      : { ...event, announcedWith: names.find((name) => name.id === id) ?? null }
  })
}
