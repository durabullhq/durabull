import { env } from '@durabull/env'
import { type Context, Hono } from 'hono'
import { deleteCookie, setCookie } from 'hono/cookie'
import { addressKey } from '../connector/gateway'
import { trustedClientIp } from '../middleware/rate-limit'
import { TokenBucketStore } from '../middleware/token-bucket'
import type { DemoAccounts, DemoVisit } from './accounts'
import { type DemoEntry, readOpening, recordVisitRefused } from './analytics'
import { demoCookieName, NO_OTHER_VISIT, NO_VISIT, RESTRICTED } from './answers'
import type { DemoConfig } from './config'
import { demoSession, isDemoRequest } from './visitor'

/** The demo that runs in the browser alone. It has no limit, so it is what is left when full. */
const BROWSER_DEMO_PATH = '/~demo'
const STARTS = { capacity: 10, refillPerSecond: 10 / 3600 }

/** Pages that may send somebody here: the public site, the dashboard and the demo itself. */
function allowedStartOrigins(config: DemoConfig, settings = process.env): Set<string> {
  const origins = new Set([config.origin])
  if (env.APP_BASE_URL) origins.add(new URL(env.APP_BASE_URL).origin)
  for (const entry of (settings.DURABULL_MARKETING_HOSTS ?? '').split(',')) {
    const host = entry.trim().toLowerCase()
    if (host) origins.add(`https://${host}`)
  }
  // On a computer without HTTPS, all of them are localhost with different ports.
  const { protocol, port } = new URL(config.origin)
  if (protocol === 'http:') origins.add(`http://localhost${port ? `:${port}` : ''}`)
  return origins
}

function saveToken(c: Context, config: DemoConfig, token: string, visit: DemoVisit): void {
  setCookie(c, demoCookieName(config), token, {
    path: '/',
    httpOnly: true,
    secure: config.origin.startsWith('https:'),
    sameSite: 'Lax',
    expires: new Date(visit.endsAt),
  })
}

export function createDemoRoutes(accounts: DemoAccounts, config: DemoConfig) {
  const starts = new TokenBucketStore()
  const startOrigins = allowedStartOrigins(config)
  const browserDemo = new URL(BROWSER_DEMO_PATH, env.APP_BASE_URL ?? config.origin).toString()

  const clientOf = (c: Context) => {
    const address = trustedClientIp((name) => c.req.header(name))
    // One household has more IPv6 addresses than there are demo accounts.
    return address && addressKey(address)
  }
  const startsTooOften = (client: string | null) =>
    client !== null && !starts.take(client, STARTS).allowed

  const open = async (c: Context, entry: DemoEntry): Promise<DemoVisit | null> => {
    const opening = readOpening(c, entry)
    const client = clientOf(c)
    // Starting over has counted already, before the visit ended.
    if (entry !== 'restart' && startsTooOften(client)) {
      recordVisitRefused(opening, 'too_often', accounts.active)
      return null
    }
    const opened = await accounts.open(client, opening)
    if (!opened) return null
    saveToken(c, config, opened.token, opened.visit)
    return opened.visit
  }
  const home = (visit: DemoVisit) => `${config.origin}/${visit.organization.slug}`

  return (
    new Hono()
      .use('*', async (c, next) => {
        if (!isDemoRequest(c)) return c.json({ error: 'Not found' }, 404)
        c.header('Cache-Control', 'no-store')
        const isRead = c.req.method === 'GET' || c.req.method === 'HEAD'
        const origin = c.req.header('Origin') ?? ''
        const isAllowed = c.req.path.endsWith('/start')
          ? startOrigins.has(origin)
          : origin === config.origin
        if (!isRead && !isAllowed) {
          return c.json(RESTRICTED, 403)
        }
        return next()
      })
      .get('/status', (c) => {
        const visit = c.get('demoVisit')
        return c.json({ slug: visit?.organization.slug ?? null, endsAt: visit?.endsAt ?? null })
      })
      // A form of the public site leads here, so the answer is a page and not data.
      .post('/start', async (c) => {
        const visit = c.get('demoVisit') ?? (await open(c, 'site'))
        return c.redirect(visit ? home(visit) : browserDemo, 303)
      })
      .post('/restart', async (c) => {
        const previous = c.get('demoVisit')
        // Whoever cannot get another one keeps the one they have.
        if (previous && (!accounts.mayStartOver() || startsTooOften(clientOf(c)))) {
          return c.json(NO_OTHER_VISIT, 429)
        }
        // First, or a visitor could not start over while every account is taken.
        if (previous) await accounts.end(previous, 'restart')
        const visit = await open(c, previous ? 'restart' : 'demo_page')
        return c.json({ url: visit ? home(visit) : browserDemo })
      })
      /** The page says that somebody is there. Its own regular requests do not count. */
      .post('/seen', (c) => {
        const visit = c.get('demoVisit')
        if (!visit) return c.json(NO_VISIT, 401)
        visit.lastUsedAt = Date.now()
        return c.json({ endsAt: visit.endsAt })
      })
      .post('/agent', async (c) => {
        const visit = c.get('demoVisit')
        if (!visit) return c.json(NO_VISIT, 401)
        const { token, expiresAt } = await accounts.createAgentToken(visit)
        return c.json({ url: `${config.origin}/mcp`, token, expiresAt })
      })
  )
}

/**
 * What the page asks the sign-in service. Better Auth never hears of a demo visit, and nothing it
 * offers, from signing in to inviting somebody, can be used on the demo hostname.
 */
export function createDemoAuthHandler(accounts: DemoAccounts, config: DemoConfig) {
  const organizationOf = (visit: DemoVisit) => ({
    ...visit.organization,
    logo: null,
    metadata: null,
    createdAt: new Date(visit.startedAt),
  })
  const memberOf = (visit: DemoVisit) => {
    const { user } = demoSession(visit)
    return {
      id: `${visit.userId}-member`,
      organizationId: visit.organization.id,
      userId: visit.userId,
      role: 'admin',
      createdAt: new Date(visit.startedAt),
      user: { id: user.id, name: user.name, email: user.email, image: null },
    }
  }
  const answers: Record<string, (visit: DemoVisit) => object> = {
    'GET /organization/list': (visit) => [organizationOf(visit)],
    'GET /organization/get-full-organization': (visit) => ({
      ...organizationOf(visit),
      members: [memberOf(visit)],
      invitations: [],
    }),
    'GET /organization/get-active-member': memberOf,
    'GET /organization/list-invitations': () => [],
    'GET /organization/list-user-invitations': () => [],
    'POST /organization/set-active': organizationOf,
  }

  return async (c: Context): Promise<Response> => {
    c.header('Cache-Control', 'no-store')
    const visit = c.get('demoVisit')
    const call = `${c.req.method} ${c.req.path.replace(/^\/api\/auth/, '')}`
    if (call === 'GET /get-session') return c.json(visit ? demoSession(visit) : null)
    if (call === 'POST /sign-out') {
      deleteCookie(c, demoCookieName(config), {
        path: '/',
        secure: config.origin.startsWith('https:'),
      })
      if (visit) await accounts.end(visit, 'left')
      return c.json({ success: true })
    }
    const answer = Object.hasOwn(answers, call) ? answers[call] : null
    if (!answer) return c.json(RESTRICTED, 403)
    return visit ? c.json(answer(visit)) : c.json(NO_VISIT, 401)
  }
}
