import { DEMO_QUEUE_NAMES } from '@durabull/fleet-demo-workload'
import { extractBearerToken } from '@durabull/mcp/auth'
import type { Context, Next } from 'hono'
import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { TokenBucketStore } from '../middleware/token-bucket'
import type { DemoAccounts, DemoVisit } from './accounts'
import { demoCookieName, NO_VISIT, RESTRICTED } from './answers'
import type { DemoConfig } from './config'
import { Line } from './line'
import { isDemoRequest } from './visitor'

/** What a visitor sends is a job or a rule, never a file. */
const MAX_BODY_BYTES = 8 * 1024
/** An agent sends its request in a longer envelope. Nothing of it is stored. */
const MAX_MCP_BODY_BYTES = 32 * 1024
/** Every run of a schedule stores its data again. */
const MAX_SCHEDULE_BYTES = 2 * 1024
/** Over a whole visit. The KV store has to fit into the memory of the server. */
const MAX_CHANGED_BYTES = 2 * 1024 * 1024
/** An open dashboard asks for about seventy a minute, so this is enough for two. */
const READS = { capacity: 200, refillPerSecond: 2.5 }
const CHANGES = { capacity: 30, refillPerSecond: 0.5 }
/** What a read costs on top: a search goes through every job, and an answer may be large. */
const SEARCH_COST = 9
const COST_PER_ANSWERED_KB = 1 / 64
/**
 * How many requests of all visits together are answered at a time, so that neither their answers
 * fill the memory nor their work keeps a customer waiting. A page asks for up to twenty things.
 */
const MAX_AT_A_TIME = 4
const MAX_PENDING = 40
const PATIENCE_MS = 15_000
/** The server keeps working on each of them. */
const MAX_RULES_AND_SCHEDULES = 40
/** Those a visitor adds, and delayed ones that are told to run now. */
const MAX_JOBS = 1_500
const MIN_SCHEDULE_INTERVAL_MS = 10_000
/** Finished jobs that a schedule may leave behind. */
const MAX_KEPT_BY_SCHEDULE = 100

/**
 * What an agent can use, for the same reason as the paths below: a tool that is added to MCP later
 * is refused until somebody puts it here.
 */
const AGENT_READS = new Set([
  'ping',
  'render_ui',
  'list_connections',
  'get_connection_overview',
  'list_queues',
  'get_queue',
  'get_queue_metrics',
  'list_jobs',
  'find_job',
  'get_job',
  'get_job_logs',
  'get_job_stacktraces',
  'explain_job_failure',
  'get_failure_events',
  'list_scheduled_jobs',
  'get_scheduled_job',
  'get_workers',
  'get_redis_health',
  'get_alert_summary',
  'list_alert_rules',
  'get_alert_rule',
  'get_alert_event',
])
const AGENT_CHANGES = new Set([
  'retry_job',
  'promote_job',
  'pause_queue',
  'resume_queue',
  'acknowledge_alert_event',
  'unacknowledge_alert_event',
  'resolve_alert_event',
  'snooze_alert_rule',
  'unsnooze_alert_rule',
])

const SEGMENT = '[^/]+'
const CONNECTION = `/api/c/(?<connection>${SEGMENT})`
const QUEUE = `${CONNECTION}/queues/${SEGMENT}`
const JOB = `${QUEUE}/jobs/${SEGMENT}`
const SCHEDULE = `${CONNECTION}/scheduled-jobs/queue/${SEGMENT}`
const RULES = `${CONNECTION}/alerts/rules`
const EVENTS = `${CONNECTION}/alerts/events`

/**
 * Everything a visitor can do, by method and whole path. What is not here is refused, so a route
 * that is added to the API later stays closed until somebody decides that it is safe for strangers:
 * it must not reach out to another server, show or take a secret, or touch more than the account.
 */
export const ALLOWED: Record<string, readonly string[]> = {
  GET: [
    '/api/health',
    '/api/app/version',
    '/api/app/config',
    '/api/mode',
    '/api/session',
    '/api/connections',
    `/api/connections/${SEGMENT}`,
    '/api/team/members',
    '/api/activity',
    '/api/activity/export',
    '/api/alerts/summary',
    '/api/alerts/events',
    '/api/alerts/destinations',
    '/api/alerts/webhook-destinations',
    '/api/alerts/integrations/linear',
    '/api/integrations/slack',
    `${CONNECTION}/queues`,
    `${CONNECTION}/queues/discovery`,
    QUEUE,
    `${QUEUE}/(?:metrics|history|flow-controls|can-delete|failed-groups|jobs)`,
    JOB,
    `${JOB}/(?:dependencies|stacktraces|logs)`,
    `${CONNECTION}/scheduled-jobs`,
    SCHEDULE,
    `${SCHEDULE}/${SEGMENT}`,
    `${CONNECTION}/metrics`,
    `${CONNECTION}/metrics/(?:redis-health|queue-history)`,
    `${CONNECTION}/workers`,
    `${CONNECTION}/redis-keys/search`,
    `${CONNECTION}/redis-keys/value/${SEGMENT}`,
    `${CONNECTION}/alerts/suggestions`,
    RULES,
    EVENTS,
  ],
  POST: [
    `/api/alerts/events/${SEGMENT}/(?:resolve|acknowledge)`,
    `${CONNECTION}/queues/discovery`,
    `${QUEUE}/(?:pause|resume|clean|purge|obliterate)`,
    `${QUEUE}/flow-controls/clear-rate-limit`,
    `${QUEUE}/failed-groups/retry`,
    `${QUEUE}/jobs`,
    `${QUEUE}/jobs/(?:retry|remove|invoke)`,
    `${JOB}/(?:data|retry)`,
    `${JOB}/(?:logs|stacktraces)/clear`,
    SCHEDULE,
    RULES,
    `${RULES}/${SEGMENT}/(?:snooze|test)`,
    `${CONNECTION}/alerts/webhooks/test`,
    `${EVENTS}/resolve-bulk`,
    `${EVENTS}/${SEGMENT}/(?:resolve|acknowledge)`,
    `${EVENTS}/${SEGMENT}/deliveries/${SEGMENT}/retry`,
  ],
  PUT: [`${QUEUE}/flow-controls`, `${SCHEDULE}/${SEGMENT}`],
  PATCH: [`${RULES}/${SEGMENT}`],
  DELETE: [
    QUEUE,
    `${JOB}/logs`,
    `${SCHEDULE}/${SEGMENT}`,
    `${CONNECTION}/redis-keys/${SEGMENT}`,
    `${RULES}/${SEGMENT}`,
    `${RULES}/${SEGMENT}/snooze`,
    `${EVENTS}/${SEGMENT}/acknowledge`,
    `/api/alerts/events/${SEGMENT}/acknowledge`,
  ],
}

const patterns = new Map(
  Object.entries(ALLOWED).map(([method, paths]) => [
    method,
    paths.map((path) => new RegExp(`^${path}$`)),
  ])
)
/** Answered to anybody: the page asks before it knows whether there is a visit. */
const PUBLIC = new Set(['/api/health', '/api/app/version', '/api/app/config', '/api/mode'])
const CREATES = [new RegExp(`^${RULES}$`), new RegExp(`^${SCHEDULE}$`)]
const ADDS_JOBS = new RegExp(`^${QUEUE}/jobs(?:/invoke)?$`)
const SEARCHES = new RegExp(`^${QUEUE}/(?:jobs|failed-groups)$`)
const CHANGES_RULE = new RegExp(`^${RULES}(?:/${SEGMENT})?$`)
const SCHEDULES = new RegExp(`^${SCHEDULE}(?:/${SEGMENT})?$`)

/** Whether a visitor may do this at all. `connection` is the one named in the path. */
export function findAllowed(method: string, path: string): { connection?: string } | null {
  for (const pattern of patterns.get(method === 'HEAD' ? 'GET' : method) ?? []) {
    const match = pattern.exec(path)
    if (match) return { connection: match.groups?.connection }
  }
  return null
}

/** Whether an agent may send this, and whether it changes something. */
export function judgeAgentRequest(body: unknown): 'read' | 'change' | null {
  // Several in one would count as one.
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const { method, params } = body as { method?: unknown; params?: { name?: unknown } | null }
  if (method !== 'tools/call') return 'read'
  const tool = String(params?.name)
  if (AGENT_CHANGES.has(tool)) return 'change'
  return AGENT_READS.has(tool) ? 'read' : null
}

/** The server looks at every queue a rule names, each minute, whether it exists or not. */
export function namesOtherQueue(body: unknown): boolean {
  const { queueName, filterQueueNames } = (body ?? {}) as Record<string, unknown>
  const names = [queueName ?? [], filterQueueNames ?? []].flat()
  return names.some((name) => !DEMO_QUEUE_NAMES.includes(name as string))
}

/** A visitor's schedule may name how many finished jobs to keep, but not all of them. */
export function keepsTooMany(body: unknown): boolean {
  const options = (body as { options?: Record<string, unknown> } | null)?.options
  return [options?.removeOnComplete, options?.removeOnFail].some(
    (keep) => keep === false || (typeof keep === 'number' && keep > MAX_KEPT_BY_SCHEDULE)
  )
}

/** BullMQ also takes a field for seconds, and every run costs time that customers need. */
export function runsTooOften(body: unknown): boolean {
  const schedule = (body as { schedule?: Record<string, unknown> } | null)?.schedule
  if (schedule?.type === 'every') return Number(schedule.everyMs) < MIN_SCHEDULE_INTERVAL_MS
  if (typeof schedule?.pattern !== 'string') return false
  const [first = '', ...rest] = schedule.pattern.trim().split(/\s+/)
  return first.toLowerCase() === '@secondly' || (rest.length >= 5 && !/^\d+$/.test(first))
}

/**
 * The server looks for the next date of a schedule step by step, and does nothing else meanwhile. For
 * one that hardly ever comes, or never (31 February), that takes a hundred times as long. With a day
 * in every month it is found at once. The month is the second field from the end, also when others
 * in front are left out.
 */
export function skipsMonths(body: unknown): boolean {
  const { pattern } = (body as { schedule?: Record<string, unknown> } | null)?.schedule ?? {}
  if (typeof pattern !== 'string') return false
  const fields = pattern.trim().split(/\s+/)
  return fields.length > 1 && fields.at(-2) !== '*'
}

/** These read every job of the queue, however few they answer. */
function isSearch(c: Context): boolean {
  const { name, data, jobId } = c.req.query()
  return SEARCHES.test(c.req.path) && (!c.req.path.endsWith('/jobs') || !!(name || data || jobId))
}

const refuse = (
  c: Context,
  status: 400 | 401 | 403 | 404 | 413 | 429,
  code: string,
  message: string
) => c.json({ error: message, code, message }, status)

/** The body, or null if it is too large. Counts what arrives, because the length may be a lie. */
async function readBody(request: Request, limit: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(part.value)
  }
  return Buffer.concat(chunks)
}

/** Undefined if it is not JSON. */
function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(body))
  } catch {
    return undefined
  }
}

/**
 * Hands on what was checked, written anew. If the route read the original bytes, whatever it reads
 * differently from the gate would be a way around the limits.
 */
function replaceBody(c: Context, body: unknown): void {
  if (!c.req.raw.bodyUsed) return
  const headers = new Headers(c.req.raw.headers)
  headers.delete('Content-Length')
  c.req.raw = new Request(c.req.raw, { headers, body: body === null ? '' : JSON.stringify(body) })
}

/**
 * Stands in front of everything else on the demo hostname (docs/adr/0004). There, only a demo visit
 * identifies the caller, and it can do what is listed above. On every other hostname it does nothing.
 */
export function createDemoGate(
  accounts: DemoAccounts,
  config: DemoConfig,
  answerAuth: (c: Context) => Promise<Response>
) {
  const reads = new TokenBucketStore()
  const changes = new TokenBucketStore()
  const line = new Line(MAX_AT_A_TIME, PATIENCE_MS)
  const cookieName = demoCookieName(config)

  const busy = (c: Context, retryAfter: number) => {
    c.header('Retry-After', String(retryAfter))
    return refuse(c, 429, 'demo_busy', 'That was a lot at once. Try again in a few seconds.')
  }
  const tooMany = (c: Context, visit: DemoVisit, isChange: boolean) => {
    const { allowed, retryAfter } = isChange
      ? changes.take(visit.id, CHANGES)
      : reads.take(visit.id, READS)
    return allowed ? null : busy(c, retryAfter)
  }

  /**
   * Waits for a turn, and only then looks at what the visit may still ask for. The body comes first:
   * whoever sends it slowly must not keep one of the few places meanwhile.
   */
  const inTurn = async (
    c: Context,
    visit: DemoVisit,
    maxBytes: number,
    answer: (body: Uint8Array | null) => Promise<Response | undefined>
  ): Promise<Response | undefined> => {
    if (visit.pending >= MAX_PENDING) return busy(c, 1)
    visit.pending += 1
    try {
      const body = await readBody(c.req.raw, maxBytes)
      const leave = await line.enter()
      try {
        return await answer(body)
      } finally {
        leave()
      }
    } finally {
      visit.pending -= 1
    }
  }

  /** Counts an answer by its size, which nobody knows before it is there. */
  const chargeAnswer = async (c: Context, visit: DemoVisit) => {
    if (!c.res.body || c.res.headers.get('Content-Type')?.startsWith('text/event-stream')) return
    const bytes = await c.res.arrayBuffer()
    c.res = new Response(bytes, c.res)
    reads.charge(visit.id, (bytes.byteLength / 1024) * COST_PER_ANSWERED_KB)
  }

  const answerAgent = async (
    c: Context,
    next: Next,
    visit: DemoVisit,
    bytes: Uint8Array | null
  ) => {
    const { method } = c.req
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return c.json(RESTRICTED, 403)
    }
    const denied = tooMany(c, visit, false)
    if (denied) return denied
    if (method === 'POST') {
      if (!bytes) return refuse(c, 413, 'demo_too_large', 'That is too large for the demo.')
      const body = parseJson(bytes)
      const kind = judgeAgentRequest(body)
      if (!kind) return c.json(RESTRICTED, 403)
      const deniedChange = kind === 'change' && tooMany(c, visit, true)
      if (deniedChange) return deniedChange
      replaceBody(c, body)
      visit.agentRequests += 1
    }
    visit.lastUsedAt = Date.now()
    await next()
    await chargeAnswer(c, visit)
  }

  const answerRead = async (c: Context, next: Next, visit: DemoVisit) => {
    const denied = tooMany(c, visit, false)
    if (denied) return denied
    if (isSearch(c)) reads.charge(visit.id, SEARCH_COST)
    await next()
    await chargeAnswer(c, visit)
  }

  const answerChange = async (
    c: Context,
    next: Next,
    visit: DemoVisit,
    bytes: Uint8Array | null
  ) => {
    const denied = tooMany(c, visit, true)
    if (denied) return denied
    const { method, path } = c.req
    const restricted = (message: string, status: 400 | 403 = 400) =>
      refuse(c, status, 'demo_restricted', message)

    if (!bytes) return refuse(c, 413, 'demo_too_large', 'That is too large for the demo.')
    const body = bytes.byteLength > 0 ? parseJson(bytes) : null
    if (body === undefined) return refuse(c, 400, 'demo_invalid', 'That is not valid JSON.')

    const isSchedule = SCHEDULES.test(path)
    if (isSchedule && runsTooOften(body)) {
      return restricted('In the demo, schedules run every ten seconds at most.')
    }
    if (isSchedule && skipsMonths(body)) {
      return restricted('In the demo, schedules have to run in every month.')
    }
    if (isSchedule && keepsTooMany(body)) {
      return restricted(
        `In the demo, a schedule keeps ${MAX_KEPT_BY_SCHEDULE} finished jobs at most.`
      )
    }
    if (CHANGES_RULE.test(path) && namesOtherQueue(body)) {
      return restricted('The demo has no such queue.')
    }

    const addsJobs = method === 'POST' && ADDS_JOBS.test(path)
    const { jobIds, jobData } = (body ?? {}) as { jobIds?: unknown; jobData?: unknown }
    const jobs = Array.isArray(jobIds) ? jobIds.length : 1
    // New data for many jobs arrives once and is stored with each of them.
    visit.changedBytes += bytes.byteLength * (addsJobs && jobData !== undefined ? jobs : 1)
    if (visit.changedBytes > MAX_CHANGED_BYTES) {
      return refuse(c, 413, 'demo_too_large', 'This demo is full. Start over to go on.')
    }
    if (method === 'POST' && CREATES.some((pattern) => pattern.test(path))) {
      if (visit.rulesAndSchedules >= MAX_RULES_AND_SCHEDULES) {
        return restricted('This demo has enough rules and schedules now.', 403)
      }
      visit.rulesAndSchedules += 1
    }
    if (addsJobs) {
      visit.jobs += jobs
      if (visit.jobs > MAX_JOBS) return restricted('That is enough jobs for this demo.', 403)
    }
    visit.lastUsedAt = Date.now()
    replaceBody(c, body)
    await next()
    if (c.res.ok) visit.changes += 1
  }

  return createMiddleware(async (c, next) => {
    if (!isDemoRequest(c)) return next()
    const { method, path } = c.req
    const isRead = method === 'GET' || method === 'HEAD'

    if (path === '/mcp' || path.startsWith('/mcp/')) {
      const visit = accounts.findByAgentToken(extractBearerToken(c.req.header('Authorization')))
      if (!visit) return c.json(NO_VISIT, 401)
      c.set('demoVisit', visit)
      return inTurn(c, visit, MAX_MCP_BODY_BYTES, (body) => answerAgent(c, next, visit, body))
    }
    // Sign-in for agents, the proxy for statistics and the like belong to customers.
    if (path.startsWith('/.well-known/') || path.startsWith('/ingest')) {
      return c.json(RESTRICTED, 404)
    }
    if (path !== '/api' && !path.startsWith('/api/')) {
      return isRead ? next() : c.json(RESTRICTED, 403)
    }

    const visit = accounts.findByToken(getCookie(c, cookieName))
    c.set('demoVisit', visit ?? undefined)
    // These check for themselves who is asking.
    if (path.startsWith('/api/demo/')) return next()
    // The page of another site can send requests here, but not without saying where it is.
    if (!isRead && c.req.header('Origin') !== config.origin) {
      return c.json(RESTRICTED, 403)
    }
    if (path.startsWith('/api/auth/')) return answerAuth(c)

    const allowed = findAllowed(method, path)
    if (!allowed) return c.json(RESTRICTED, 403)
    if (PUBLIC.has(path)) return next()
    if (!visit) return c.json(NO_VISIT, 401)
    // Most likely the previous demo of this visitor, still open in another tab. It says the same
    // about the connection of somebody else, whether it exists or not.
    if (allowed.connection !== undefined && allowed.connection !== visit.connectionId) {
      return c.json(NO_VISIT, 401)
    }
    const maxBytes = SCHEDULES.test(path) ? MAX_SCHEDULE_BYTES : MAX_BODY_BYTES
    return inTurn(c, visit, maxBytes, (body) =>
      isRead ? answerRead(c, next, visit) : answerChange(c, next, visit, body)
    )
  })
}
