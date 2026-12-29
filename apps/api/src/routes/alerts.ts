import { featureForDeliveryType, PLANS, requiredPlanForFeature } from '@durabull/billing'
import {
  alertCheckCursorRepository,
  alertDeliveryRepository,
  alertDestinationRepository,
  alertEventRepository,
  alertRuleRepository,
  alertWebhookDestinationRepository,
  decryptSecret,
  eq,
  getDb,
  linearIntegrationRepository,
  organization,
  redisDiscoveredQueueRepository,
} from '@durabull/dal'
import { zValidator } from '@hono/zod-validator'
import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { changedFields, describeActivity } from '../activity/middleware'
import {
  assertCapacity,
  hasFeature,
  isResourceSuspended,
  rebalanceCapacity,
  requireDeliveryFeature,
  suspendedResourceIds,
} from '../billing/entitlements'
import { withAnnouncers } from '../lib/alert-announcements'
import {
  type AlertEvaluation,
  type CursorState,
  evaluateRedisHealthRule,
  evaluateRule,
  planHistory,
  type QueueSnapshot,
} from '../lib/alert-evaluator'
import { advanceHistory, historySource, restoreHistory } from '../lib/alert-history'
import { processAlertDeliveries } from '../lib/alert-notifier'
import {
  confirmWithEvents,
  createScanBudget,
  describeRefusal,
  readQueueSnapshot,
} from '../lib/alert-queue-sample'
import { findRefusals } from '../lib/alert-refusals'
import { createWorkerNames, readQueueSignals } from '../lib/alert-signal-sample'
import {
  backlogConfigSchema,
  isWorkerListProblem,
  scheduleMissedConfigSchema,
  WORKER_LIST_PROBLEMS,
  workersMissingConfigSchema,
} from '../lib/alert-signals'
import { readSuggestionFacts, type SuggestionFacts, UNKNOWN_FACTS } from '../lib/alert-suggestions'
import {
  mergeWebhookSecretsOnUpdate,
  resolveWebhookTestSecret,
  sanitizeAlertDeliveryForClient,
  sanitizeNotificationChannels,
  validateWebhookUrls,
} from '../lib/alert-webhook-channels'
import { sendRateLimitedTestWebhook } from '../lib/alert-webhook-rate-limit'
import { withVisibleActor } from '../lib/authless'
import { getConnectionRedisOptions } from '../lib/connection-options'
import { stampPagerDutyChannels } from '../lib/pagerduty/pages'
import { waitForQueueDiscovery } from '../lib/queue-discovery'
import { getQueue, getRedis } from '../lib/redis'
import {
  buildRedisHealthSnapshot,
  REDIS_HEALTH_CURSOR_SCOPE,
  REDIS_HEALTH_EVENT_SCOPE,
  type RedisHealthSnapshot,
  redisHealthConfigSchema,
  restoreRedisHealthSnapshot,
} from '../lib/redis-health'
import { getRedisHealthSampleIntervalMs } from '../lib/redis-health-history'
import {
  findActiveSlackInstallation,
  queueSlackMessageSync,
  SLACK_WORKSPACE_CHANGED_MESSAGE,
  slackDestinationMatchesWorkspace,
} from '../lib/slack/alerts'

const alertTypeSchema = z.enum([
  'failure_threshold',
  'failure_rate',
  'queue_stalled',
  'job_failed',
  'redis_health',
  'workers_missing',
  'backlog',
  'schedule_missed',
])
const queueFilterModeSchema = z.enum(['include', 'exclude'])
const alertEventStatusSchema = z.enum(['firing', 'resolved', 'suppressed'])
const REDIS_LIVE_TEST_TIMEOUT_MS = 20_000

/** A Redis user without the right to run scripts cannot even count jobs. */
function explainRefusal(error: unknown): never {
  const refusal = describeRefusal(error)
  if (!refusal) throw error
  throw new HTTPException(400, {
    res: Response.json({ error: `Durabull cannot check this queue. ${refusal}` }, { status: 400 }),
  })
}

const emailNotificationChannelSchema = z.object({
  type: z.literal('email'),
  target: z.string().email(),
})
const linearNotificationChannelSchema = z.object({
  type: z.literal('linear'),
  target: z.literal('org-default'),
  teamId: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  labelIds: z.array(z.string().min(1)).max(50).optional(),
  assigneeId: z.string().min(1).optional(),
  stateId: z.string().min(1).optional(),
  priority: z.number().int().min(0).max(4).optional(),
})
const webhookNotificationChannelSchema = z
  .object({
    type: z.literal('webhook'),
    url: z.string().url().max(2048),
    secret: z.string().min(16).max(256).optional(),
  })
  .strict()
const savedWebhookNotificationChannelSchema = z
  .object({
    type: z.literal('webhook'),
    destinationId: z.string().uuid(),
  })
  .strict()

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Redis test timed out after ${timeoutMs}ms`)),
          timeoutMs
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
const destinationNotificationChannelSchema = z
  .object({
    type: z.literal('destination'),
    destinationId: z.string().uuid(),
  })
  .strict()
const notificationChannelSchema = z.union([
  emailNotificationChannelSchema,
  linearNotificationChannelSchema,
  webhookNotificationChannelSchema,
  savedWebhookNotificationChannelSchema,
  destinationNotificationChannelSchema,
])

const testWebhookSchema = z.object({
  url: z.string().url().max(2048),
  secret: z.string().min(16).max(256).optional(),
  ruleId: z.string().uuid().optional(),
})

const createRuleSchema = z.object({
  name: z.string().min(1).max(200),
  type: alertTypeSchema,
  queueName: z.string().min(1).nullable().optional().default(null),
  queueFilterMode: queueFilterModeSchema.nullable().optional().default(null),
  filterQueueNames: z.array(z.string().min(1)).max(500).optional().default([]),
  config: z.record(z.unknown()),
  notificationChannels: z.array(notificationChannelSchema).max(10).default([]),
  cooldownMinutes: z.number().int().min(1).max(1440).default(30),
  enabled: z.boolean().default(true),
  /** Return the rule that already watches the same thing instead of adding a second one. */
  onlyIfMissing: z.boolean().optional().default(false),
})

const updateRuleSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  type: alertTypeSchema.optional(),
  queueName: z.string().min(1).nullable().optional(),
  queueFilterMode: queueFilterModeSchema.nullable().optional(),
  filterQueueNames: z.array(z.string().min(1)).max(500).optional(),
  config: z.record(z.unknown()).optional(),
  notificationChannels: z.array(notificationChannelSchema).max(10).optional(),
  cooldownMinutes: z.number().int().min(1).max(1440).optional(),
  enabled: z.boolean().optional(),
})

const snoozeRuleSchema = z.object({
  // Up to 7 days.
  minutes: z.number().int().min(1).max(10080),
})

type AlertRuleRow = Awaited<ReturnType<typeof alertRuleRepository.findByConnection>>[number]

function computeRuleState(rule: AlertRuleRow): 'active' | 'snoozed' | 'disabled' {
  if (!rule.enabled) return 'disabled'
  if (rule.mutedUntil && rule.mutedUntil.getTime() > Date.now()) return 'snoozed'
  return 'active'
}

function serializeAlertRule(rule: AlertRuleRow, suspended = false) {
  return {
    ...rule,
    state: computeRuleState(rule),
    // Paused by the plan's rule or connection limit: it does not evaluate
    // until the owner restores it or upgrades.
    suspended,
    notificationChannels: sanitizeNotificationChannels(
      Array.isArray(rule.notificationChannels) ? rule.notificationChannels : []
    ),
  }
}

function redisHealthMetric(config: unknown): string | null {
  const parsed = redisHealthConfigSchema.safeParse(config)
  return parsed.success ? parsed.data.metric : null
}

/** Same condition type on the same queues. Thresholds and channels may differ. */
function watchesTheSame(
  rule: AlertRuleRow,
  input: Pick<AlertRuleRow, 'type' | 'queueName' | 'queueFilterMode' | 'config'> & {
    filterQueueNames: string[]
  }
): boolean {
  if (rule.type !== input.type) return false
  if (rule.type === 'redis_health') {
    return redisHealthMetric(rule.config) === redisHealthMetric(input.config)
  }
  const names = (list: string[] | null) => JSON.stringify([...new Set(list ?? [])].sort())
  // Neither a queue nor a filter: every queue, like "exclude" without names.
  const mode = ({
    queueName,
    queueFilterMode,
  }: Pick<AlertRuleRow, 'queueName' | 'queueFilterMode'>) =>
    queueFilterMode ?? (queueName ? null : 'exclude')
  return (
    (rule.queueName ?? null) === (input.queueName ?? null) &&
    mode(rule) === mode(input) &&
    names(rule.filterQueueNames) === names(input.filterQueueNames)
  )
}

const SUGGESTION_MAX_QUEUES = 500
const SUGGESTION_TIMEOUT_MS = 3_000
const SUGGESTION_MAX_READS = 20
const SUGGESTION_MAX_READS_PER_ORGANIZATION = 2

/**
 * The reads that are running, by organization, connection and how it is reached. An answer that
 * comes too late cannot be cancelled: its commands wait in memory until Redis answers or the client
 * is closed. So a connection never has more than one of them, and there is a limit for all. The one
 * per organization keeps a customer whose Redis hangs from taking the reads of the others.
 */
const suggestionReads = new Map<
  string,
  { organizationId: string; facts: Promise<SuggestionFacts>; isLate: boolean }
>()
/** Limits that were logged. Each is forgotten when a read that counts for it ends. */
const loggedReadLimits = new Set<string>()

function hasRoomForSuggestionRead(organizationId: string): boolean {
  let ofOrganization = 0
  for (const read of suggestionReads.values()) {
    if (read.organizationId === organizationId) ofOrganization += 1
  }
  const isOrganizationFull = ofOrganization >= SUGGESTION_MAX_READS_PER_ORGANIZATION
  if (!isOrganizationFull && suggestionReads.size < SUGGESTION_MAX_READS) return true
  const limit = isOrganizationFull ? `organization ${organizationId}` : 'all organizations'
  if (!loggedReadLimits.has(limit)) {
    loggedReadLimits.add(limit)
    console.warn(
      `[alerts] Limit of running reads for suggested alerts reached for ${limit} (${isOrganizationFull ? ofOrganization : suggestionReads.size}). Suggestions are shown without measurements until one ends.`
    )
  }
  return false
}

/** Unknown, not an error, when Redis does not answer in time: the suggestions work without it. */
async function connectionSuggestionFacts(c: Context): Promise<SuggestionFacts> {
  const connectionId = c.get('connectionId')
  const organizationId = c.get('organizationId') as string
  const readFacts = async (): Promise<SuggestionFacts> => {
    // The answer is asked for once, so it should not miss the queues that are being discovered.
    // If that fails, the queues that are known already still count.
    await waitForQueueDiscovery(connectionId).catch(() => {})
    const found = await redisDiscoveredQueueRepository.listByConnection(connectionId, {
      offset: 0,
      limit: SUGGESTION_MAX_QUEUES + 1,
    })
    if (found.length === 0) return UNKNOWN_FACTS
    const names = found.slice(0, SUGGESTION_MAX_QUEUES).map((queue) => queue.name)
    const redis = await getRedis(
      connectionId,
      c.get('connectionUrl'),
      c.get('connectionName'),
      getConnectionRedisOptions(c)
    )
    const facts = await readSuggestionFacts(redis, c.get('connectionPrefix') || 'bull', names)
    if (found.length === names.length) return facts
    // Some queues say nothing about the ones that were left out, except that there are schedules.
    return {
      ...UNKNOWN_FACTS,
      hasSchedules: facts.hasSchedules || null,
      problem: facts.problem,
    }
  }
  const key = JSON.stringify([
    organizationId,
    connectionId,
    c.get('connectionUrl'),
    c.get('connectionPrefix'),
    getConnectionRedisOptions(c),
  ])
  let read = suggestionReads.get(key)
  if (!read) {
    if (!hasRoomForSuggestionRead(organizationId)) return UNKNOWN_FACTS
    const facts = readFacts().finally(() => {
      suggestionReads.delete(key)
      loggedReadLimits.delete(`organization ${organizationId}`)
      loggedReadLimits.delete('all organizations')
    })
    read = { organizationId, facts, isLate: false }
    suggestionReads.set(key, read)
    // Whoever waits handles the error. After the time limit, nobody does.
    read.facts.catch(() => {})
  }
  // Waiting again for a Redis that hangs would only keep more requests in memory.
  if (read.isLate) return UNKNOWN_FACTS
  try {
    return await withTimeout(read.facts, SUGGESTION_TIMEOUT_MS)
  } catch (error) {
    if (suggestionReads.get(key) === read) read.isLate = true
    return { ...UNKNOWN_FACTS, problem: describeRefusal(error) }
  }
}

const app = new Hono()
  // What the suggested alerts need to know about the connection. Read once, when they are shown.
  .get('/suggestions', async (c) => {
    if (!c.get('organizationId')) {
      return c.json({ error: 'Organization is required' }, 403)
    }
    return c.json(await connectionSuggestionFacts(c))
  })
  .get('/rules', async (c) => {
    const connectionId = c.get('connectionId')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const [rules, suspendedRules, suspendedDestinations] = await Promise.all([
      alertRuleRepository.findByConnection(connectionId, organizationId),
      suspendedResourceIds(organizationId, 'alert_rule'),
      suspendedResourceIds(organizationId, 'alert_destination'),
    ])

    // Sidecar with the referenced destinations so the UI can render names
    // without another round-trip or mutating the channel payloads.
    const referencedIds = new Set<string>()
    for (const rule of rules) {
      for (const channel of Array.isArray(rule.notificationChannels)
        ? rule.notificationChannels
        : []) {
        const destinationId = (channel as { destinationId?: unknown }).destinationId
        if (typeof destinationId === 'string') referencedIds.add(destinationId)
      }
    }
    const destinations = await alertDestinationRepository.listByIds(
      [...referencedIds],
      organizationId
    )

    // The monitor stores this on every poll. It holds for the whole connection.
    const listProblem = rules.some((rule) => rule.type === 'workers_missing' && rule.enabled)
      ? await alertCheckCursorRepository.findWorkerListProblem(
          connectionId,
          new Date(Date.now() - 24 * 60 * 60_000)
        )
      : null
    const cannotList = isWorkerListProblem(listProblem) ? WORKER_LIST_PROBLEMS[listProblem] : null
    const refusalOf = rules.some((rule) => rule.type !== 'redis_health' && rule.enabled)
      ? await findRefusals(connectionId)
      : () => null

    return c.json({
      rules: rules.map((rule) => ({
        ...serializeAlertRule(rule, suspendedRules.has(rule.id)),
        cannotCheck: rule.enabled
          ? (refusalOf(rule) ?? (rule.type === 'workers_missing' ? cannotList : null))
          : null,
      })),
      destinations: destinations.map((destination) => ({
        id: destination.id,
        name: destination.name,
        type: destination.type,
        enabled: destination.enabled,
        suspended: suspendedDestinations.has(destination.id),
      })),
    })
  })
  .post('/rules', zValidator('json', createRuleSchema), async (c) => {
    const { onlyIfMissing, ...body } = c.req.valid('json')
    const connectionId = c.get('connectionId')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const configError = validateAlertConfig(body.type, body.config)
    if (configError) {
      return c.json({ error: configError }, 400)
    }
    const channelError = await validateNotificationChannels(
      body.notificationChannels,
      organizationId
    )
    if (channelError) {
      return c.json({ error: channelError }, 400)
    }

    const ruleInput = {
      ...(body.type === 'redis_health'
        ? { ...body, queueName: null, queueFilterMode: null, filterQueueNames: [] }
        : body),
      connectionId,
      organizationId,
    }
    const isSame = (rule: AlertRuleRow) => watchesTheSame(rule, ruleInput)
    const answerExisting = async () => {
      if (!onlyIfMissing) return null
      const rules = await alertRuleRepository.findByConnection(connectionId, organizationId)
      const existing = rules.find(isSame)
      if (!existing) return null
      describeActivity(c, { unchanged: true })
      const suspended = await isResourceSuspended('alert_rule', existing.id)
      return c.json({ rule: serializeAlertRule(existing, suspended), created: false }, 200)
    }
    // Before the limits: a rule that is already there needs no room, so a retry succeeds on a
    // full plan. The create below repeats the check under a lock.
    const answer = await answerExisting()
    if (answer) return answer

    // At a limit it is looked for again: a parallel request may have taken the last place for it.
    const count = await alertRuleRepository.countByConnection(connectionId, organizationId)
    if (count >= 50) {
      return (
        (await answerExisting()) ??
        c.json({ error: 'Maximum of 50 alert rules per connection' }, 400)
      )
    }
    if (body.enabled) {
      try {
        await assertCapacity(organizationId, 'alerts.enabled')
      } catch (error) {
        const created = await answerExisting()
        if (created) return created
        throw error
      }
    }

    const describe = (rule: AlertRuleRow) =>
      describeActivity(c, {
        queueName: rule.queueName,
        targetId: rule.id,
        targetName: rule.name,
      })
    if (onlyIfMissing) {
      const { rule, created } = await alertRuleRepository.createIfMissing(ruleInput, isSame)
      if (created) describe(rule)
      else describeActivity(c, { unchanged: true })
      const suspended = !created && (await isResourceSuspended('alert_rule', rule.id))
      return c.json({ rule: serializeAlertRule(rule, suspended), created }, created ? 201 : 200)
    }
    const rule = await alertRuleRepository.create(ruleInput)
    describe(rule)

    return c.json({ rule: serializeAlertRule(rule), created: true }, 201)
  })
  .patch('/rules/:ruleId', zValidator('json', updateRuleSchema), async (c) => {
    const { ruleId } = c.req.param()
    const body = c.req.valid('json')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const existingRule = await alertRuleRepository.findById(ruleId, organizationId)
    if (!existingRule) {
      return c.json({ error: 'Rule not found' }, 404)
    }
    // Read at the end: until then `body` lacks the webhook secrets the client never gets.
    describeActivity(c, () => ({
      queueName: existingRule.queueName,
      targetName: existingRule.name,
      detail: { changed: changedFields(body, existingRule) },
    }))
    if (body.enabled === true && !existingRule.enabled) {
      await assertCapacity(organizationId, 'alerts.enabled')
    }

    if (body.type !== undefined || body.config !== undefined) {
      const nextType = body.type ?? existingRule.type
      const nextConfig = body.config ?? ((existingRule.config ?? {}) as Record<string, unknown>)
      const configError = validateAlertConfig(nextType, nextConfig)
      if (configError) {
        return c.json({ error: configError }, 400)
      }
    }
    if (body.notificationChannels !== undefined) {
      const channelError = await validateNotificationChannels(
        body.notificationChannels,
        organizationId
      )
      if (channelError) {
        return c.json({ error: channelError }, 400)
      }
      body.notificationChannels = mergeWebhookSecretsOnUpdate(
        body.notificationChannels,
        (existingRule.notificationChannels ?? []) as unknown[]
      )
      body.notificationChannels = await stampPagerDutyChannels(
        body.notificationChannels,
        (existingRule.notificationChannels ?? []) as unknown[],
        organizationId
      )
    }

    const nextType = body.type ?? existingRule.type
    const nextConfig = body.config ?? existingRule.config
    const redisMetricChanged =
      existingRule.type === 'redis_health' &&
      nextType === 'redis_health' &&
      redisHealthMetric(existingRule.config) !== redisHealthMetric(nextConfig)
    const scopeChanged =
      (body.type !== undefined && body.type !== existingRule.type) ||
      redisMetricChanged ||
      (body.queueName !== undefined && body.queueName !== existingRule.queueName) ||
      (body.queueFilterMode !== undefined &&
        body.queueFilterMode !== existingRule.queueFilterMode) ||
      (body.filterQueueNames !== undefined &&
        JSON.stringify(body.filterQueueNames) !== JSON.stringify(existingRule.filterQueueNames))

    if (nextType === 'redis_health') {
      body.queueName = null
      body.queueFilterMode = null
      body.filterQueueNames = []
    }

    const shouldResolveActive = body.enabled === false || scopeChanged
    const { rule, conflict } = await alertRuleRepository.updateIfCurrent(
      ruleId,
      organizationId,
      body,
      existingRule,
      { resolveActive: shouldResolveActive }
    )
    if (conflict) {
      return c.json({ error: 'Rule changed concurrently. Reload and retry.' }, 409)
    }
    if (!rule) {
      return c.json({ error: 'Rule not found' }, 404)
    }
    // Disabling a rule frees allowance for one the plan had paused.
    if (existingRule.enabled && body.enabled === false) await rebalanceCapacity(organizationId)

    return c.json({
      rule: serializeAlertRule(rule, await isResourceSuspended('alert_rule', rule.id)),
    })
  })
  .delete('/rules/:ruleId', async (c) => {
    const { ruleId } = c.req.param()
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const existingRule = await alertRuleRepository.findById(ruleId, organizationId)
    if (!existingRule) {
      return c.json({ error: 'Rule not found' }, 404)
    }

    describeActivity(c, { queueName: existingRule.queueName, targetName: existingRule.name })

    const deletionRequestedAt = new Date()
    const { rule: disabledRule, conflict } = await alertRuleRepository.updateIfCurrent(
      ruleId,
      organizationId,
      { enabled: false, deletionRequestedAt, deletionRetryAt: deletionRequestedAt },
      existingRule,
      { resolveActive: true }
    )
    if (conflict) {
      return c.json({ error: 'Rule changed concurrently. Reload and retry.' }, 409)
    }
    if (!disabledRule) return c.json({ error: 'Rule not found' }, 404)
    await rebalanceCapacity(organizationId)
    // The rule disappears from user-facing queries immediately, but remains
    // as a tombstone until bounded background outbox batches have synchronized
    // external incidents. This preserves cascade-linked delivery metadata.
    return c.json({ success: true, deletionPending: true }, 202)
  })
  .post('/rules/:ruleId/snooze', zValidator('json', snoozeRuleSchema), async (c) => {
    const { ruleId } = c.req.param()
    const { minutes } = c.req.valid('json')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    // Snooze silences the rule without resolving its open incidents — they
    // stay frozen and resolve on the first poll after the snooze expires.
    const rule = await alertRuleRepository.setMutedUntil(
      ruleId,
      organizationId,
      new Date(Date.now() + minutes * 60_000)
    )
    if (!rule) {
      return c.json({ error: 'Rule not found' }, 404)
    }
    describeActivity(c, { queueName: rule.queueName, targetName: rule.name })

    return c.json({ rule: serializeAlertRule(rule) })
  })
  .delete('/rules/:ruleId/snooze', async (c) => {
    const { ruleId } = c.req.param()
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const rule = await alertRuleRepository.setMutedUntil(ruleId, organizationId, null)
    if (!rule) {
      return c.json({ error: 'Rule not found' }, 404)
    }
    describeActivity(c, { queueName: rule.queueName, targetName: rule.name })

    return c.json({ rule: serializeAlertRule(rule) })
  })
  .post(
    '/rules/:ruleId/test',
    zValidator(
      'query',
      z.object({
        deliver: z.enum(['true', 'false']).optional(),
      })
    ),
    async (c) => {
      const { ruleId } = c.req.param()
      const { deliver: deliverQuery } = c.req.valid('query')
      const deliver = deliverQuery === 'true'
      const connectionId = c.get('connectionId')
      const connectionUrl = c.get('connectionUrl')
      const connectionPrefix = c.get('connectionPrefix')
      const redisOptions = getConnectionRedisOptions(c)
      const connectionName = c.get('connectionName')
      const organizationId = c.get('organizationId')
      if (!organizationId) {
        return c.json({ error: 'Organization is required' }, 403)
      }

      const rule = await alertRuleRepository.findById(ruleId, organizationId)
      if (!rule) {
        return c.json({ error: 'Rule not found' }, 404)
      }

      let queueName: string
      let snapshot: QueueSnapshot | RedisHealthSnapshot
      let evaluation: AlertEvaluation

      if (rule.type === 'redis_health') {
        queueName = REDIS_HEALTH_EVENT_SCOPE
        const cursorRow = await alertCheckCursorRepository.findByConnectionQueue(
          connectionId,
          REDIS_HEALTH_CURSOR_SCOPE
        )
        const previous = restoreRedisHealthSnapshot(cursorRow?.lastMetricsSnapshot)
        const redis = await getRedis(connectionId, connectionUrl, connectionName, redisOptions, {
          cache: false,
        })
        try {
          snapshot = buildRedisHealthSnapshot(
            await withTimeout(redis.info(), REDIS_LIVE_TEST_TIMEOUT_MS),
            connectionName,
            new Date(),
            previous
          )
        } finally {
          redis.disconnect?.(false)
        }
        evaluation = evaluateRedisHealthRule(rule, snapshot)
      } else {
        // The form stores the chosen queues as a filter, so test one the rule really watches.
        const filtered = rule.filterQueueNames ?? []
        let resolvedQueueName =
          (rule.queueFilterMode === 'include' ? filtered[0] : null) ?? rule.queueName
        if (!resolvedQueueName) {
          const excluded = new Set(rule.queueFilterMode === 'exclude' ? filtered : [])
          const discovered = await redisDiscoveredQueueRepository.listByConnection(connectionId, {
            offset: 0,
            limit: excluded.size + 1,
          })
          resolvedQueueName = discovered.find((row) => !excluded.has(row.name))?.name ?? null
        }
        if (!resolvedQueueName) {
          return c.json({ error: 'No queue available to test this rule yet' }, 400)
        }
        queueName = resolvedQueueName

        const queue = await getQueue(
          connectionId,
          connectionUrl,
          queueName,
          connectionPrefix,
          redisOptions,
          { allowMissing: true }
        )
        const cursorRow = await alertCheckCursorRepository.findByConnectionQueue(
          connectionId,
          queueName
        )
        const stored = restoreHistory(
          (cursorRow?.lastMetricsSnapshot as { history?: unknown } | null | undefined)?.history
        )
        const source = historySource({ url: connectionUrl, prefix: connectionPrefix })
        // What was seen in another Redis says nothing about this one.
        const sameRedis = !stored?.source || stored.source === source
        const previous = sameRedis ? stored : null
        const cursor: CursorState | null =
          cursorRow && sameRedis
            ? {
                lastCheckedAt: cursorRow.lastCheckedAt,
                lastFailedCount: cursorRow.lastFailedCount,
                lastCompletedCount: cursorRow.lastCompletedCount,
              }
            : null

        const plan = planHistory([rule])
        let sampled = await readQueueSnapshot(queue, queueName, connectionName, {
          plan,
          newestFailure: previous?.newestFailure ?? null,
        }).catch(explainRefusal)
        if (plan.signals) {
          const names = createWorkerNames()
          const read = await readQueueSignals(queue, plan.signals, names, { alwaysList: true })
          sampled = { ...sampled, ...read }
        }
        const capturedAt = new Date()
        snapshot = sampled
        const history = advanceHistory({
          previous,
          cursor,
          snapshot: sampled,
          capturedAt,
          plan,
          pollIntervalMs: getRedisHealthSampleIntervalMs(),
        })
        const confirmed = await confirmWithEvents(
          queue,
          { ...sampled, history },
          [rule],
          capturedAt,
          plan,
          createScanBudget()
        )
        evaluation = evaluateRule(rule, confirmed, cursor, capturedAt)
      }

      const notificationChannels = Array.isArray(rule.notificationChannels)
        ? rule.notificationChannels
        : []

      let webhookTests:
        | Array<{
            url: string
            success: boolean
            httpStatus: number | null
            durationMs: number
            error?: string
          }>
        | undefined

      if (deliver) {
        const webhookChannels = await resolveWebhookTestChannels(
          notificationChannels,
          organizationId
        )
        // Sending a test is a webhook delivery like any other. Without the
        // feature each channel reports why, and the evaluation above is
        // still returned.
        const webhookFeature = featureForDeliveryType('webhook')
        const webhooksIncluded =
          webhookChannels.length === 0 ||
          !webhookFeature ||
          (await hasFeature(organizationId, webhookFeature))
        const organizationSlug = await getOrganizationSlug(organizationId)
        const notSent = (url: string, error: string) => ({
          url,
          success: false,
          httpStatus: null,
          durationMs: 0,
          error,
        })
        webhookTests = await Promise.all(
          webhookChannels.map(async (channel) => {
            if ('error' in channel) return notSent(channel.url, channel.error)
            if (!webhooksIncluded) {
              return notSent(
                channel.url,
                `Webhook alerts are part of the ${PLANS[requiredPlanForFeature(webhookFeature ?? 'alerts.webhook')].name} plan, so no test was sent.`
              )
            }

            const result = await sendRateLimitedTestWebhook({
              url: channel.url,
              secret: channel.secret,
              organizationId,
              organizationSlug,
              connectionId,
              connectionName,
              ruleId: rule.id,
              ruleName: rule.name,
              ruleType: rule.type,
              queueName,
            })
            return {
              url: channel.url,
              success: result.success,
              httpStatus: result.httpStatus,
              durationMs: result.durationMs,
              error: result.error,
            }
          })
        )
      }

      return c.json({ evaluation, snapshot, webhookTests })
    }
  )
  .post('/webhooks/test', zValidator('json', testWebhookSchema), async (c) => {
    const body = c.req.valid('json')
    const connectionId = c.get('connectionId')
    const connectionName = c.get('connectionName')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }
    await requireDeliveryFeature(organizationId, 'webhook')

    let ruleName = 'Webhook test'
    let ruleType = 'job_failed'
    let queueName = 'example-queue'
    let ruleChannels: unknown[] | null = null

    if (body.ruleId) {
      const rule = await alertRuleRepository.findById(body.ruleId, organizationId)
      if (!rule) {
        return c.json({ error: 'Rule not found' }, 404)
      }
      ruleName = rule.name
      ruleType = rule.type
      queueName = rule.queueName ?? queueName
      ruleChannels = Array.isArray(rule.notificationChannels) ? rule.notificationChannels : []
    }

    const secret = resolveWebhookTestSecret(body.url, body.secret, ruleChannels)
    const urlError = await validateWebhookUrls(
      [{ type: 'webhook', url: body.url, secret }],
      organizationId
    )
    if (urlError) {
      return c.json({ error: urlError }, 400)
    }

    const organizationSlug = await getOrganizationSlug(organizationId)
    const result = await sendRateLimitedTestWebhook({
      url: body.url,
      secret,
      organizationId,
      organizationSlug,
      connectionId,
      connectionName,
      ruleId: body.ruleId,
      ruleName,
      ruleType,
      queueName,
    })

    if (result.error?.includes('rate limit')) {
      return c.json({ error: result.error }, 429)
    }

    return c.json({
      success: result.success,
      httpStatus: result.httpStatus,
      durationMs: result.durationMs,
      error: result.error,
    })
  })
  .get(
    '/events',
    zValidator(
      'query',
      z.object({
        offset: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(20),
        status: alertEventStatusSchema.optional(),
        queueName: z.string().min(1).optional(),
        jobId: z.string().min(1).optional(),
        acknowledged: z.enum(['true', 'false']).optional(),
        alertRuleId: z.string().uuid().optional(),
      })
    ),
    async (c) => {
      const { offset, limit, status, queueName, jobId, acknowledged, alertRuleId } =
        c.req.valid('query')
      const connectionId = c.get('connectionId')
      const organizationId = c.get('organizationId')
      if (!organizationId) {
        return c.json({ error: 'Organization is required' }, 403)
      }

      const events = await alertEventRepository.findByConnection(connectionId, organizationId, {
        offset,
        limit,
        status,
        queueName,
        jobId,
        acknowledged: acknowledged === undefined ? undefined : acknowledged === 'true',
        alertRuleId,
      })
      return c.json({
        events: await withAnnouncers(await attachDeliveries(events), organizationId),
      })
    }
  )
  .post(
    '/events/resolve-bulk',
    zValidator(
      'json',
      z.object({
        eventIds: z.array(z.string().uuid()).min(1).max(500),
      })
    ),
    async (c) => {
      const { eventIds } = c.req.valid('json')
      const connectionId = c.get('connectionId')
      const organizationId = c.get('organizationId')
      if (!organizationId) {
        return c.json({ error: 'Organization is required' }, 403)
      }

      const resolvedEvents = await alertEventRepository.resolveMany(eventIds, organizationId, {
        connectionId,
        resolvedBy: c.get('user')?.id ?? null,
      })
      queueSlackMessageSync(resolvedEvents.map((event) => event.id))
      describeActivity(c, { count: resolvedEvents.length })

      return c.json({
        resolvedCount: resolvedEvents.length,
        events: resolvedEvents,
      })
    }
  )
  .post('/events/:eventId/resolve', async (c) => {
    const { eventId } = c.req.param()
    const connectionId = c.get('connectionId')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const existing = await alertEventRepository.findById(eventId, organizationId)
    if (!existing || existing.connectionId !== connectionId) {
      return c.json({ error: 'Event not found' }, 404)
    }
    describeActivity(c, { queueName: existing.queueName })
    if (existing.status === 'suppressed') {
      return c.json({ error: 'Suppressed events are informational and cannot be resolved.' }, 409)
    }
    if (existing.status === 'resolved') {
      return c.json({ error: 'This alert event is already resolved.' }, 409)
    }
    const event = await alertEventRepository.resolve(
      eventId,
      organizationId,
      'manual',
      c.get('user')?.id ?? null
    )
    if (!event) {
      return c.json({ error: 'The alert event changed before it could be resolved.' }, 409)
    }
    queueSlackMessageSync([event.id])

    return c.json({ event })
  })
  .post('/events/:eventId/acknowledge', async (c) => {
    const { eventId } = c.req.param()
    const connectionId = c.get('connectionId')
    const organizationId = c.get('organizationId')
    const user = c.get('user')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }
    if (!user) {
      return c.json({ error: 'Authentication is required to acknowledge alerts' }, 401)
    }

    const existing = await alertEventRepository.findById(eventId, organizationId)
    if (!existing || existing.connectionId !== connectionId) {
      return c.json({ error: 'Event not found' }, 404)
    }
    describeActivity(c, { queueName: existing.queueName })

    const event = await alertEventRepository.acknowledge(eventId, organizationId, user.id)
    if (event) queueSlackMessageSync([event.id])
    if (!event) {
      return c.json({ error: 'Only unacknowledged firing events can be acknowledged.' }, 409)
    }

    return c.json({ event: withVisibleActor({ ...event, acknowledgedByName: user.name }) })
  })
  .delete('/events/:eventId/acknowledge', async (c) => {
    const { eventId } = c.req.param()
    const connectionId = c.get('connectionId')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const existing = await alertEventRepository.findById(eventId, organizationId)
    if (!existing || existing.connectionId !== connectionId) {
      return c.json({ error: 'Event not found' }, 404)
    }
    describeActivity(c, { queueName: existing.queueName })

    const event = await alertEventRepository.unacknowledge(eventId, organizationId)
    if (event) queueSlackMessageSync([event.id])
    if (!event) {
      return c.json({ error: 'Only acknowledged firing events can be unacknowledged.' }, 409)
    }

    return c.json({ event: { ...event, acknowledgedByName: null } })
  })
  .post('/events/:eventId/deliveries/:deliveryId/retry', async (c) => {
    const { eventId, deliveryId } = c.req.param()
    const connectionId = c.get('connectionId')
    const organizationId = c.get('organizationId')
    if (!organizationId) {
      return c.json({ error: 'Organization is required' }, 403)
    }

    const event = await alertEventRepository.findById(eventId, organizationId)
    if (!event || event.connectionId !== connectionId) {
      return c.json({ error: 'Event not found' }, 404)
    }
    describeActivity(c, { queueName: event.queueName })

    const reset = await alertDeliveryRepository.resetForRetry(deliveryId, eventId)
    if (!reset) {
      return c.json({ error: 'Delivery not found or is not in a retryable state.' }, 404)
    }

    // Dispatch only needs the connection identity, which the connection
    // middleware already resolved into context — no refetch/decrypt required.
    const connection = { id: connectionId, name: c.get('connectionName') }

    const rule = await alertRuleRepository.findById(event.alertRuleId, organizationId)
    await processAlertDeliveries(event, connection, rule?.name ?? 'Durabull alert', {
      deliveryId,
    })

    const [refreshed] = await attachDeliveries([event])
    return c.json({ event: refreshed })
  })

async function attachDeliveries<T extends { id: string }>(events: T[]) {
  return Promise.all(
    events.map(async (event) => ({
      ...withVisibleActor(event),
      deliveries: (await alertDeliveryRepository.listByEvent(event.id)).map((delivery) =>
        sanitizeAlertDeliveryForClient(delivery)
      ),
    }))
  )
}

function validateAlertConfig(type: string, config: Record<string, unknown>): string | null {
  switch (type) {
    case 'failure_threshold': {
      const schema = z.object({
        count: z.number().int().min(1).max(10000),
        windowMinutes: z.number().int().min(1).max(1440),
      })
      const result = schema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'failure_rate': {
      const schema = z.object({
        rate: z.number().min(0.01).max(1),
        windowMinutes: z.number().int().min(1).max(1440),
        minSample: z.number().int().min(1).max(100000),
      })
      const result = schema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'queue_stalled': {
      const schema = z.object({
        stalledMinutes: z.number().int().min(1).max(1440),
      })
      const result = schema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'job_failed': {
      const schema = z.object({
        maxIssuesPerPoll: z.number().int().min(1).max(500).optional(),
      })
      const result = schema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'redis_health': {
      const result = redisHealthConfigSchema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'workers_missing': {
      const result = workersMissingConfigSchema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'backlog': {
      const result = backlogConfigSchema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    case 'schedule_missed': {
      const result = scheduleMissedConfigSchema.safeParse(config)
      return result.success ? null : `Invalid config: ${result.error.message}`
    }
    default:
      return `Unknown alert type: ${type}`
  }
}

async function validateNotificationChannels(
  channels: z.infer<typeof notificationChannelSchema>[],
  organizationId: string
): Promise<string | null> {
  const inlineWebhookChannels = channels.filter(
    (channel): channel is z.infer<typeof webhookNotificationChannelSchema> =>
      channel.type === 'webhook' && 'url' in channel
  )
  // Premium delivery channels need the plan's capability. Denials propagate
  // as the standard feature_not_entitled response.
  for (const type of new Set(channels.map((channel) => channel.type))) {
    await requireDeliveryFeature(organizationId, type)
  }
  const inlineWebhookTargets = new Set<string>()
  for (const channel of inlineWebhookChannels) {
    if (inlineWebhookTargets.has(channel.url)) {
      return 'Duplicate custom webhook URLs are not allowed on the same alert rule.'
    }
    inlineWebhookTargets.add(channel.url)
  }
  const webhookError = await validateWebhookUrls(inlineWebhookChannels, organizationId)
  if (webhookError) return webhookError

  // Duplicates are checked across both the legacy saved-webhook variant and
  // the generalized destination variant — the same destination referenced via
  // both would enqueue two deliveries for every incident.
  const referencedDestinationIds = new Set<string>()
  for (const channel of channels) {
    const isSavedWebhook = channel.type === 'webhook' && 'destinationId' in channel
    const isDestination = channel.type === 'destination'
    if (!isSavedWebhook && !isDestination) continue

    if (referencedDestinationIds.has(channel.destinationId)) {
      return 'Each destination can only be routed once per alert rule.'
    }
    referencedDestinationIds.add(channel.destinationId)

    const destination = await alertDestinationRepository.findById(
      channel.destinationId,
      organizationId
    )
    if (!destination) {
      return isDestination
        ? 'Notification destination not found.'
        : 'Webhook destination not found.'
    }
    if (isSavedWebhook && destination.type !== 'webhook') {
      return `Destination "${destination.name}" is not a webhook destination.`
    }
    if (!destination.enabled) {
      return `Destination "${destination.name}" is disabled.`
    }
    if (await isResourceSuspended('alert_destination', destination.id)) {
      return `Destination "${destination.name}" is paused because it is above your plan's destination limit.`
    }
    await requireDeliveryFeature(organizationId, destination.type)
    if (destination.type === 'slack') {
      const installation = await findActiveSlackInstallation(organizationId)
      if (!installation) {
        return 'Slack must be connected before alert rules can route to Slack destinations.'
      }
      if (!slackDestinationMatchesWorkspace(destination, installation)) {
        return `Destination "${destination.name}": ${SLACK_WORKSPACE_CHANGED_MESSAGE}`
      }
    }
    if (destination.type === 'webhook' && destination.encryptedSigningSecret) {
      try {
        decryptSecret(destination.encryptedSigningSecret)
      } catch {
        return `Webhook destination "${destination.name}" signing secret could not be decrypted.`
      }
    }
    if (destination.type === 'linear') {
      const integration = await linearIntegrationRepository.findByOrganization(organizationId)
      if (!integration || integration.validationStatus !== 'valid') {
        return 'Linear integration must be configured and valid before Linear alert routing can be enabled.'
      }
      const config = (destination.config ?? {}) as { teamId?: string }
      if (!config.teamId && !integration.defaultTeamId) {
        return 'Linear alert routing requires a teamId or organization default team.'
      }
    }
  }

  const linearChannels = channels.filter((channel) => channel.type === 'linear')
  if (linearChannels.length > 1) {
    return 'Only one Linear notification channel is supported per rule.'
  }
  if (linearChannels.length === 0) return null

  const integration = await linearIntegrationRepository.findByOrganization(organizationId)
  if (!integration || integration.validationStatus !== 'valid') {
    return 'Linear integration must be configured and valid before Linear alert routing can be enabled.'
  }

  const missingTeam = linearChannels.some(
    (channel) => !channel.teamId && !integration.defaultTeamId
  )
  return missingTeam ? 'Linear alert routing requires a teamId or organization default team.' : null
}

type WebhookTestChannel =
  | {
      url: string
      secret?: string
    }
  | {
      url: string
      error: string
    }

async function resolveWebhookTestChannels(
  channels: unknown[],
  organizationId: string
): Promise<WebhookTestChannel[]> {
  const results: WebhookTestChannel[] = []

  for (const channel of channels) {
    if (
      typeof channel !== 'object' ||
      channel === null ||
      (channel as { type?: string }).type !== 'webhook'
    ) {
      continue
    }

    const url = (channel as { url?: unknown }).url
    if (typeof url === 'string') {
      results.push({
        url,
        secret:
          typeof (channel as { secret?: unknown }).secret === 'string'
            ? (channel as { secret: string }).secret
            : undefined,
      })
      continue
    }

    const destinationId = (channel as { destinationId?: unknown }).destinationId
    if (typeof destinationId !== 'string') continue

    const destination = await alertWebhookDestinationRepository.findById(
      destinationId,
      organizationId
    )
    if (!destination || !destination.url) {
      results.push({
        url: `destination:${destinationId}`,
        error: 'Webhook destination not found.',
      })
      continue
    }
    const destinationUrl = destination.url
    if (!destination.enabled) {
      results.push({
        url: destinationUrl,
        error: `Webhook destination "${destination.name}" is disabled.`,
      })
      continue
    }
    if (await isResourceSuspended('alert_destination', destination.id)) {
      results.push({
        url: destinationUrl,
        error: `Webhook destination "${destination.name}" is paused by your plan’s destination limit.`,
      })
      continue
    }

    try {
      results.push({
        url: destinationUrl,
        secret: destination.encryptedSigningSecret
          ? decryptSecret(destination.encryptedSigningSecret)
          : undefined,
      })
    } catch {
      results.push({
        url: destinationUrl,
        error: `Webhook destination "${destination.name}" signing secret could not be decrypted.`,
      })
    }
  }

  return results
}

async function getOrganizationSlug(organizationId: string): Promise<string | null> {
  const db = await getDb()
  const rows = await db
    .select({ slug: organization.slug })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)

  return rows[0]?.slug ?? null
}

export default app
