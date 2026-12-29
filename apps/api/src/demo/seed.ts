import {
  type DemoAccountRows,
  encodeQueueHistoryEntry,
  queueHistoryKey,
  queueHistorySource,
  uuidv7,
} from '@durabull/dal'
import {
  DEMO_CONNECTION,
  DEMO_OUTAGE,
  DEMO_PAST_OUTAGE,
  type DemoQueueHistory,
} from '@durabull/fleet-demo-workload'
import { demoOrganizationId, demoRedisUrl, demoUserId } from '@durabull/utils/demo-account'
import { DEMO_ORGANIZATION_NAME, DEMO_VISITOR_NAME } from './seed-names'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const SAMPLE_MINUTES = 5
const DAY_SAMPLES = (24 * 60) / SAMPLE_MINUTES
const HOURLY_DAYS = 7

export interface DemoAccountIdentity {
  leaseId: string
  slug: string
  prefix: string
  connectionId: string
}

/** What the store reports about itself right now, so that its past fits its present. */
export interface DemoStoreHealth {
  usedMemoryBytes: number
  residentMemoryBytes: number
  memoryCapacityBytes: number
  connectedClients: number
  maxClients: number
}

const dateAt = (at: number) => new Date(at)
/** Lists are ordered by these ids, so an entry from the past needs an id from then. */
function uuidAt(at: number): string {
  const time = Math.floor(at).toString(16).padStart(12, '0')
  return `${time.slice(0, 8)}-${time.slice(8)}${uuidv7().slice(13)}`
}
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

/** Everything a demo account has in the database when its visitor arrives. */
export function createDemoRows(
  identity: DemoAccountIdentity,
  history: DemoQueueHistory[],
  health: DemoStoreHealth,
  now = Date.now()
): DemoAccountRows {
  const { leaseId, slug, prefix, connectionId } = identity
  const organizationId = demoOrganizationId(leaseId)
  const daysAgo = (days: number) => dateAt(now - days * 24 * HOUR_MS)
  const person = (key: string, name: string, role: string, days: number) => ({
    id: demoUserId(leaseId, key),
    name,
    role,
    // `.invalid` can never receive mail (RFC 2606).
    email: `${key}@${slug}.invalid`,
    createdAt: daysAgo(days),
  })
  const people = [
    person('visitor', DEMO_VISITOR_NAME, 'admin', 0),
    person('priya', 'Priya Raman', 'owner', 210),
    person('marco', 'Marco Bianchi', 'admin', 180),
    person('jordan', 'Jordan Lee', 'member', 95),
  ] as const
  const [, priya, marco, jordan] = people

  const outageAt = now - DEMO_OUTAGE.startedMinutesAgo * MINUTE_MS
  const pastOutageAt = now - DEMO_PAST_OUTAGE.startedMinutesAgo * MINUTE_MS
  const pastOutageEnd = pastOutageAt + DEMO_PAST_OUTAGE.minutes * MINUTE_MS

  const inbox = { id: uuidAt(now - 40 * 24 * HOUR_MS), name: 'On-call inbox' }
  const webhook = { id: uuidAt(now - 39 * 24 * HOUR_MS), name: 'Incident webhook' }
  const channels = [
    { type: 'destination', destinationId: inbox.id },
    { type: 'destination', destinationId: webhook.id },
  ]
  const rule = (days: number) => ({
    id: uuidAt(now - days * 24 * HOUR_MS),
    organizationId,
    connectionId,
    notificationChannels: channels,
    createdAt: daysAgo(days),
  })
  const paymentRule = {
    ...rule(38),
    name: 'Payments are failing',
    type: 'failure_threshold' as const,
    queueName: DEMO_OUTAGE.queueName,
    config: { count: 5, windowMinutes: 15 },
  }
  const shipmentRule = {
    ...rule(36),
    name: 'Shipment failure rate',
    type: 'failure_rate' as const,
    queueName: DEMO_PAST_OUTAGE.queueName,
    config: { rate: 0.2, windowMinutes: 15, minSample: 10 },
  }
  const backlogRule = {
    ...rule(20),
    name: 'Backlog is growing',
    type: 'backlog' as const,
    queueName: null,
    config: { minWaiting: 25, backlogMinutes: 1 },
  }

  const paymentFailures = sum(queueOf(history, DEMO_OUTAGE.queueName).failed.slice(0, 15))
  const past = queueOf(history, DEMO_PAST_OUTAGE.queueName)
  const pastWindow = {
    failed: sum(past.failed.slice(DEMO_PAST_OUTAGE.startedMinutesAgo - 10).slice(0, 10)),
    completed: sum(past.completed.slice(DEMO_PAST_OUTAGE.startedMinutesAgo - 10).slice(0, 10)),
  }
  const pastTotal = Math.max(1, pastWindow.failed + pastWindow.completed)
  const pastRate = pastWindow.failed / pastTotal

  const incident = { organizationId, connectionId }
  const firedAt = dateAt(outageAt + 3 * MINUTE_MS)
  const firing = {
    ...incident,
    id: uuidAt(firedAt.getTime()),
    alertRuleId: paymentRule.id,
    queueName: paymentRule.queueName,
    type: paymentRule.type,
    status: 'firing' as const,
    summary: `${paymentFailures} jobs failed in ${paymentRule.queueName} (last 15 min, threshold: 5)`,
    context: {
      delta: paymentFailures,
      failuresInWindow: paymentFailures,
      currentFailed: queueOf(history, DEMO_OUTAGE.queueName).keptFailures,
      threshold: 5,
      windowMinutes: 15,
    },
    firedAt,
    notificationSentAt: dateAt(firedAt.getTime() + 2_000),
    createdAt: firedAt,
  }
  const pastFiredAt = dateAt(pastOutageAt + 6 * MINUTE_MS)
  const resolved = {
    ...incident,
    id: uuidAt(pastFiredAt.getTime()),
    alertRuleId: shipmentRule.id,
    queueName: shipmentRule.queueName,
    type: shipmentRule.type,
    status: 'resolved' as const,
    summary: `${Math.round(pastRate * 100)}% failure rate in ${shipmentRule.queueName} (${pastWindow.failed}/${pastTotal} jobs in the last 15 min, threshold: 20%)`,
    context: {
      rate: pastRate,
      failedInWindow: pastWindow.failed,
      completedInWindow: pastWindow.completed,
      totalProcessed: pastTotal,
      minSample: 10,
      threshold: 0.2,
      windowMinutes: 15,
    },
    firedAt: pastFiredAt,
    notificationSentAt: dateAt(pastFiredAt.getTime() + 2_000),
    acknowledgedAt: dateAt(pastFiredAt.getTime() + 4 * MINUTE_MS),
    acknowledgedBy: marco.id,
    resolvedAt: dateAt(pastOutageEnd + 12 * MINUTE_MS),
    linearResolutionReason: 'auto_condition_cleared' as const,
    createdAt: pastFiredAt,
  }
  const deliveries = [firing, resolved].flatMap((event) =>
    [
      { ...inbox, type: 'email' },
      { ...webhook, type: 'webhook' },
    ].map((destination) => ({
      alertEventId: event.id,
      organizationId,
      channelType: 'destination' as const,
      target: `destination:${destination.id}`,
      status: 'delivered' as const,
      attemptCount: 1,
      providerMetadata: {
        type: 'destination',
        destinationId: destination.id,
        resolvedType: destination.type,
        destinationName: destination.name,
        simulated: true,
      },
      createdAt: event.notificationSentAt,
    }))
  )

  const entry = (
    at: number,
    actor: { id: string; name: string },
    action: string,
    more: { queueName?: string; targetId?: string; targetName?: string; count?: number } = {}
  ) => ({
    id: uuidAt(at),
    createdAt: dateAt(at),
    organizationId,
    source: 'app' as const,
    actorId: actor.id,
    actorName: actor.name,
    action,
    connectionId,
    connectionName: DEMO_CONNECTION.name,
    ...more,
  })

  return {
    organization: {
      id: organizationId,
      name: DEMO_ORGANIZATION_NAME,
      slug,
      // When the visit began. Leftovers are found by it.
      createdAt: dateAt(now),
    },
    // The weekly summary goes to confirmed addresses, also in a release that knows no demo accounts.
    users: people.map(({ role: _, ...user }) => ({ ...user, emailVerified: false })),
    members: people.map(({ id, role, createdAt }) => ({
      id: `${id}-member`,
      organizationId,
      userId: id,
      role,
      createdAt,
    })),
    connection: {
      id: connectionId,
      organizationId,
      name: DEMO_CONNECTION.name,
      url: demoRedisUrl(leaseId),
      prefix,
      environment: DEMO_CONNECTION.environment,
      isDefault: true,
      createdAt: daysAgo(210),
    },
    // Known since before the history begins, or its idle queues would count as new ones.
    queues: history.map(({ name }) => ({
      connectionId,
      name,
      state: 'confirmed' as const,
      lastDiscoveredAt: dateAt(now),
      createdAt: daysAgo(210),
    })),
    destinations: [
      {
        id: inbox.id,
        organizationId,
        name: inbox.name,
        type: 'email',
        config: { target: `oncall@${slug}.invalid` },
        createdAt: daysAgo(40),
      },
      {
        id: webhook.id,
        organizationId,
        name: webhook.name,
        type: 'webhook',
        url: `https://hooks.${slug}.invalid/incidents`,
        createdAt: daysAgo(39),
      },
    ],
    rules: [paymentRule, shipmentRule, backlogRule],
    events: [firing, resolved],
    deliveries,
    activity: [
      entry(now - 26 * HOUR_MS, priya, 'alert.rule_updated', {
        targetId: backlogRule.id,
        targetName: backlogRule.name,
      }),
      entry(now - 22 * HOUR_MS, jordan, 'queue.paused', { queueName: 'email-delivery' }),
      entry(now - 22 * HOUR_MS + 9 * MINUTE_MS, jordan, 'queue.resumed', {
        queueName: 'email-delivery',
      }),
      entry(resolved.acknowledgedAt.getTime(), marco, 'alert.incident_acknowledged', {
        queueName: resolved.queueName,
        targetId: resolved.id,
      }),
      entry(pastOutageEnd + 3 * MINUTE_MS, marco, 'job.retried', {
        queueName: resolved.queueName,
        count: 18,
      }),
    ],
    queueHistory: createQueueHistory(connectionId, prefix, demoRedisUrl(leaseId), history, now),
    redisHealth: createHealthHistory(connectionId, health, now),
  }
}

function queueOf(history: DemoQueueHistory[], name: string): DemoQueueHistory {
  const queue = history.find((candidate) => candidate.name === name)
  if (!queue) throw new Error(`The demo has no queue ${name}`)
  return queue
}

function createQueueHistory(
  connectionId: string,
  prefix: string,
  url: string,
  history: DemoQueueHistory[],
  now: number
): DemoAccountRows['queueHistory'] {
  const source = queueHistorySource(url, prefix)
  const row = (capturedAt: number, minutes: number, minutesAgo: number, scale = 1) => {
    const totals = {
      waiting: 0,
      delayed: 0,
      active: 0,
      failed: 0,
      added: 0,
      completed: 0,
      failures: 0,
    }
    const queues: Record<string, string> = {}
    for (const queue of history) {
      const count = (series: number[]) =>
        Math.round(sum(series.slice(minutesAgo, minutesAgo + minutes)) * scale)
      const completed = count(queue.completed)
      const failures = count(queue.failed)
      const values = {
        // What a sample happens to catch: about what arrives within ten seconds.
        waiting: Math.round((completed / minutes / 6) * Math.random() * 2),
        delayed: Math.round(failures / minutes),
        active: Math.round((completed / minutes / 12) * Math.random() * 2),
        failed: Math.min(queue.keptFailures, sum(queue.failed.slice(minutesAgo)) || 0),
        added: completed + failures,
        completed,
        failures,
      }
      for (const key of Object.keys(values) as (keyof typeof values)[]) totals[key] += values[key]
      const encoded = encodeQueueHistoryEntry({
        ...values,
        oldestWaitingSeconds: values.waiting > 0 ? 1 + Math.round(Math.random() * 8) : null,
        addedUnknown: 0,
        completedUnknown: 0,
        failuresUnknown: 0,
        gap: null,
      })
      if (encoded) queues[queueHistoryKey(queue.name)] = encoded
    }
    const seconds = minutes * 60
    return {
      connectionId,
      resolutionMinutes: minutes,
      capturedAt: dateAt(capturedAt),
      sampleCount: minutes / SAMPLE_MINUTES,
      source,
      countedSeconds: seconds,
      queueCount: history.length,
      sampledQueues: history.length,
      ...totals,
      oldestWaitingSeconds: totals.waiting > 0 ? 8 : null,
      addedSeconds: seconds,
      completedSeconds: seconds,
      failuresSeconds: seconds,
      queues,
    }
  }

  const rows: DemoAccountRows['queueHistory'] = []
  // The slot that is still running is left to the sampler.
  const slot = Math.floor(now / (SAMPLE_MINUTES * MINUTE_MS)) * SAMPLE_MINUTES * MINUTE_MS
  for (let index = 1; index < DAY_SAMPLES; index += 1) {
    const at = slot - index * SAMPLE_MINUTES * MINUTE_MS
    rows.push(row(at, SAMPLE_MINUTES, Math.max(0, Math.floor((now - at) / MINUTE_MS) - 5)))
  }
  // The days before look like the last one, a little busier or quieter.
  const hour = Math.floor(now / HOUR_MS) * HOUR_MS
  for (let index = 1; index < HOURLY_DAYS * 24; index += 1) {
    const day = Math.floor(index / 24)
    const minutesAgo = Math.min((index % 24) * 60, 24 * 60 - 60)
    rows.push(
      row(hour - index * HOUR_MS, 60, minutesAgo, day === 0 ? 1 : 0.85 + Math.random() * 0.3)
    )
  }
  return rows
}

/** Every minute for the last hour and every three before, which is as fine as the charts are. */
function createHealthHistory(
  connectionId: string,
  health: DemoStoreHealth,
  now: number
): DemoAccountRows['redisHealth'] {
  const rows: DemoAccountRows['redisHealth'] = []
  const currentMinute = Math.floor(now / MINUTE_MS)
  for (let minutesAgo = 1; minutesAgo < 24 * 60; minutesAgo += 1) {
    const minute = currentMinute - minutesAgo
    if (minutesAgo > 60 && minute % 3 !== 0) continue
    const wave = 0.94 + 0.05 * Math.sin(minutesAgo / 47) + Math.random() * 0.02
    const usedMemoryBytes = Math.round(health.usedMemoryBytes * wave)
    const residentMemoryBytes = Math.max(usedMemoryBytes, health.residentMemoryBytes)
    const connectedClients = Math.max(
      1,
      health.connectedClients + Math.round(Math.random() * 3 - 1)
    )
    rows.push({
      connectionId,
      capturedAt: dateAt(minute * MINUTE_MS),
      memoryCapacitySource: 'maxmemory',
      memoryCapacityBytes: health.memoryCapacityBytes,
      memoryUsagePercent: (usedMemoryBytes / health.memoryCapacityBytes) * 100,
      usedMemoryBytes,
      residentMemoryBytes,
      cpuUsagePercent: 1.5 + Math.random() * 2,
      memoryFragmentationRatio: residentMemoryBytes / usedMemoryBytes,
      memoryFragmentationBytes: residentMemoryBytes - usedMemoryBytes,
      connectedClients,
      maxClients: health.maxClients,
      connectedClientsPercent: (connectedClients / health.maxClients) * 100,
      blockedClients: 9,
      evictedKeys: 0,
      evictedKeysPerMinute: 0,
      rejectedConnections: 0,
      rejectedConnectionsPerMinute: 0,
    })
  }
  return rows
}
