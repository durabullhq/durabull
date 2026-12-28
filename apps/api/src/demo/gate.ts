import { extractBearerToken } from '@durabull/mcp/auth'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { TokenBucketStore } from '../middleware/token-bucket'
import type { DemoAccounts, DemoVisit } from './accounts'
import { demoCookieName, NO_VISIT, RESTRICTED } from './answers'
import type { DemoConfig } from './config'
import { isDemoRequest } from './visitor'

/** What a visitor sends is a job or a rule, never a file. */
const MAX_BODY_BYTES = 8 * 1024
/** An agent sends its request in a longer envelope. */
const MAX_MCP_BODY_BYTES = 32 * 1024
/** Over a whole visit. The KV store has to fit into the memory of the server. */
const MAX_CHANGED_BYTES = 2 * 1024 * 1024
/** An open dashboard asks for about seventy a minute. */
const READS = { capacity: 200, refillPerSecond: 5 }
const CHANGES = { capacity: 30, refillPerSecond: 0.5 }
/** Alert rules and schedules, because the server keeps working on each of them. */
const MAX_CREATED = 40
/** Also those a visitor runs again, a hundred at a time. */
const MAX_JOBS = 1_500
const MIN_SCHEDULE_INTERVAL_MS = 10_000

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
const ALLOWED: Record<string, readonly string[]> = {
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
const SCHEDULES = new RegExp(`^${SCHEDULE}(?:/${SEGMENT})?$`)

/** Whether a visitor may do this at all. `connection` is the one named in the path. */
export function findAllowed(method: string, path: string): { connection?: string } | null {
  for (const pattern of patterns.get(method === 'HEAD' ? 'GET' : method) ?? []) {
    const match = pattern.exec(path)
    if (match) return { connection: match.groups?.connection }
  }
  return null
}

/** BullMQ also takes a field for seconds, and every run costs time that customers need. */
export function runsTooOften(body: unknown): boolean {
  const schedule = (body as { schedule?: Record<string, unknown> } | null)?.schedule
  if (schedule?.type === 'every') return Number(schedule.everyMs) < MIN_SCHEDULE_INTERVAL_MS
  if (typeof schedule?.pattern !== 'string') return false
  const [first = '', ...rest] = schedule.pattern.trim().split(/\s+/)
  return first.toLowerCase() === '@secondly' || (rest.length >= 5 && !/^\d+$/.test(first))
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

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString('utf8'))
  } catch {
    return null
  }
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
  const cookieName = demoCookieName(config)

  const tooMany = (c: Context, visit: DemoVisit, isChange: boolean) => {
    const { allowed, retryAfter } = isChange
      ? changes.take(visit.id, CHANGES)
      : reads.take(visit.id, READS)
    if (allowed) return null
    c.header('Retry-After', String(retryAfter))
    return refuse(c, 429, 'demo_busy', 'That was a lot at once. Try again in a few seconds.')
  }

  return createMiddleware(async (c, next) => {
    if (!isDemoRequest(c)) return next()
    const { method, path } = c.req
    const isRead = method === 'GET' || method === 'HEAD'

    if (path === '/mcp' || path.startsWith('/mcp/')) {
      const visit = accounts.findByAgentToken(extractBearerToken(c.req.header('Authorization')))
      if (!visit) return c.json(NO_VISIT, 401)
      const denied = tooMany(c, visit, false)
      if (denied) return denied
      const body = isRead ? null : await readBody(c.req.raw, MAX_MCP_BODY_BYTES)
      if (body) c.req.raw = new Request(c.req.raw, { body: Buffer.from(body) })
      else if (!isRead) return refuse(c, 413, 'demo_too_large', 'That is too large for the demo.')
      visit.lastUsedAt = Date.now()
      c.set('demoVisit', visit)
      return next()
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
    // Says the same whether the connection of somebody else exists or not.
    if (allowed.connection !== undefined && allowed.connection !== visit.connectionId) {
      return c.json(RESTRICTED, 404)
    }
    const denied = tooMany(c, visit, !isRead)
    if (denied) return denied
    if (isRead) return next()

    const body = await readBody(c.req.raw, MAX_BODY_BYTES)
    if (!body) return refuse(c, 413, 'demo_too_large', 'That is too large for the demo.')
    visit.changedBytes += body.byteLength
    if (visit.changedBytes > MAX_CHANGED_BYTES) {
      return refuse(c, 413, 'demo_too_large', 'This demo is full. Start over to go on.')
    }
    if (SCHEDULES.test(path) && runsTooOften(parseJson(body))) {
      return refuse(
        c,
        400,
        'demo_restricted',
        'In the demo, schedules run every ten seconds at most.'
      )
    }
    if (method === 'POST' && CREATES.some((pattern) => pattern.test(path))) {
      if (visit.created >= MAX_CREATED) {
        return refuse(c, 403, 'demo_restricted', 'This demo has enough rules and schedules now.')
      }
      visit.created += 1
    }
    if (method === 'POST' && ADDS_JOBS.test(path)) {
      const { jobIds } = (parseJson(body) ?? {}) as { jobIds?: unknown }
      visit.jobs += Array.isArray(jobIds) ? jobIds.length : 1
      if (visit.jobs > MAX_JOBS) {
        return refuse(c, 403, 'demo_restricted', 'That is enough jobs for this demo.')
      }
    }
    visit.lastUsedAt = Date.now()
    if (body.byteLength > 0) c.req.raw = new Request(c.req.raw, { body: Buffer.from(body) })
    return next()
  })
}
