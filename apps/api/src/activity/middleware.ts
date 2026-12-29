import { isDeepStrictEqual } from 'node:util'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { matchedRoutes } from 'hono/route'
import { type ActivityAction, isRoutine, RECORDED_ROUTES, UNRECORDED_ROUTES } from './catalog'
import { type ActivityInput, logActivityError, recordActivity } from './recorder'

/** What only the handler knows. Names and counts, never values that could be sensitive. */
type ActivityNote = Pick<
  ActivityInput,
  'connectionId' | 'connectionName' | 'queueName' | 'targetId' | 'targetName' | 'count' | 'detail'
> & {
  /** Records a request the recorder would skip, such as a GET that finishes a sign-in at Slack. */
  action?: ActivityAction
  /** For requests without an active organization, such as OAuth callbacks. */
  organizationId?: string
  /** Who did it, when the request itself cannot tell: a callback may arrive without a session. */
  actor?: { id: string; name: string | null }
  /** The request succeeded without changing anything, so there is nothing to record. */
  unchanged?: boolean
}

declare module 'hono' {
  interface ContextVariableMap {
    activityNote: (() => ActivityNote) | undefined
  }
}

/**
 * Tells the recorder what this request is about. Pass a function for values that are only known
 * at the end: it is read after the handler, also when the handler failed half way.
 */
export function describeActivity(c: Context, note: ActivityNote | (() => ActivityNote)): void {
  c.set('activityNote', typeof note === 'function' ? note : () => note)
}

/** The names of submitted settings whose value differs from the stored one. */
export function changedFields(input: object, stored: object): string[] {
  const before = stored as Record<string, unknown>
  return Object.entries(input)
    .filter(
      // Not compared as text: Postgres stores the keys of an object in an order of its own.
      ([key, value]) =>
        value !== undefined && !isDeepStrictEqual(asJson(value), asJson(before[key]))
    )
    .map(([key]) => key)
}

const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null))

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Refusals by role. Other 4xx answers (a typo, a plan limit) say nothing about who did what. */
const REFUSAL_CODES = new Set(['read_only_role', 'org_admin_required', 'billing_owner_required'])

/** The route that answered, as registered, for example `DELETE /api/connections/:id`. */
function answeredRoute(c: Context): string | null {
  // Hono answers HEAD with the GET route.
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method
  // Middleware is registered for every method, so this is the first of the route's own handlers.
  const route = matchedRoutes(c).find((candidate) => candidate.method === method)
  return route ? `${route.method} ${route.path}` : null
}

function pathParams(route: string, path: string): Record<string, string> {
  const values = path.split('/')
  const params: Record<string, string> = {}
  route
    .slice(route.indexOf(' ') + 1)
    .split('/')
    .forEach((part, index) => {
      if (!part.startsWith(':') || values[index] === undefined) return
      try {
        params[part.slice(1)] = decodeURIComponent(values[index])
      } catch {
        params[part.slice(1)] = values[index]
      }
    })
  return params
}

async function outcomeOf(c: Context, note: ActivityNote): Promise<ActivityInput['outcome'] | null> {
  const { status } = c.res
  const done = note.count
  if (status >= 500) return 'failed'
  const incomplete = note.detail?.failed || note.detail?.unfinished
  if (status < 400) return incomplete ? 'failed' : 'success'
  if (status === 403) {
    const body = (await c.res
      .clone()
      .json()
      .catch(() => null)) as { code?: string } | null
    return REFUSAL_CODES.has(body?.code ?? '') ? 'refused' : null
  }
  // Stopped after part of the work, for example a purge that met a locked job.
  return done || incomplete ? 'failed' : null
}

/**
 * Records every changing request of the signed-in API once it is answered. Mounted once, around
 * the session and role checks, so a new route is recorded without doing anything, and refused
 * attempts are too. It adds no query before the response.
 */
export const activityRecorder = createMiddleware(async (c, next) => {
  await next()
  try {
    await recordRequest(c)
  } catch (error) {
    logActivityError('Could not describe a request', error)
  }
})

async function recordRequest(c: Context): Promise<void> {
  const readNote = c.get('activityNote')
  const isRead = READ_METHODS.has(c.req.method)
  if (isRead && !readNote) return
  const route = answeredRoute(c)
  if (!route || (!isRead && UNRECORDED_ROUTES.has(route))) return
  const note = readNote?.() ?? {}
  if (isRead && !note.action) return

  const actor = note.actor ?? c.get('user')
  const organizationId = note.organizationId ?? c.get('organizationId')
  if (!actor || !organizationId) return

  const params = pathParams(route, c.req.path)
  // Set once the connection proved to be the organization's. The path only holds a claim.
  if (params.connectionId && !c.get('connectionId')) return
  const outcome = await outcomeOf(c, note)
  if (!outcome) return

  const known = Object.hasOwn(RECORDED_ROUTES, route)
  const action = note.action ?? (known ? RECORDED_ROUTES[route] : 'other.changed')
  if (outcome === 'success' && note.unchanged) return
  // A retry that found nothing to retry.
  if (outcome === 'success' && note.count === 0 && isRoutine(action)) return

  const isConnectionRoute = / \/api\/(connections|connectors)\/:id/.test(route)
  recordActivity({
    organizationId,
    source: 'app',
    actor: { id: actor.id, name: actor.name },
    action,
    outcome,
    connectionId:
      note.connectionId ?? c.get('connectionId') ?? (isConnectionRoute ? params.id : null),
    connectionName: note.connectionName ?? c.get('connectionName'),
    queueName: note.queueName ?? params.queueName,
    targetId:
      note.targetId ??
      params.jobId ??
      params.schedulerId ??
      params.ruleId ??
      params.eventId ??
      params.destinationId ??
      params.key ??
      (isConnectionRoute ? null : params.id),
    targetName: note.targetName ?? (known || note.action ? null : route),
    count: note.count,
    detail: note.detail,
  })
}
