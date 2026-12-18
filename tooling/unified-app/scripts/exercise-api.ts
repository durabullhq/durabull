import { createHash, createHmac } from 'node:crypto'
import { parseSseJson } from '@durabull/mcp/testing'

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

type ActorRequest = (path: string, body?: unknown, extra?: RequestInit) => Promise<Response>
export async function exerciseApi(
  origin: string,
  redisUrl: string,
  proofToken: string,
  options: {
    allowSelfSignedCerts?: boolean
    runtimeName?: string
    beforeSignOut?: (request: ActorRequest, connectionId: string) => Promise<void>
  } = {}
) {
  const requestProof = (input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set('x-durabull-proof-token', proofToken)
    return fetch(input, { ...init, headers })
  }
  function actor() {
    const cookies = new Map<string, string>()
    const request = async (path: string, body?: unknown, extra: RequestInit = {}) => {
      const headers = new Headers(extra.headers)
      headers.set('origin', origin)
      headers.set(
        'content-type',
        body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json'
      )
      headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '))
      const response = await requestProof(`${origin}${path}`, {
        ...extra,
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body:
          body === undefined
            ? undefined
            : body instanceof URLSearchParams
              ? body
              : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
      })
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';', 1)[0]!
        const at = pair.indexOf('=')
        cookies.set(pair.slice(0, at), pair.slice(at + 1))
      }
      return response
    }
    const json = async (path: string, body?: unknown, expected = 200) => {
      const response = await request(path, body)
      const text = await response.text()
      assert(
        response.status === expected,
        `${path}: expected ${expected}, got ${response.status}: ${text.slice(0, 500)}`
      )
      return JSON.parse(text)
    }
    return Object.assign(json, { request })
  }

  const owner = actor()
  const outsider = actor()
  await owner('/api/health')
  await owner('/api/connections', undefined, 403)
  const password = `Proof-${crypto.randomUUID()}!`
  const suffix = crypto.randomUUID().slice(0, 8)
  await owner('/api/auth/sign-up/email', {
    name: 'Proof Owner',
    email: `owner-${suffix}@example.com`,
    password,
  })
  const org = await owner('/api/auth/organization/create', {
    name: 'Proof Organization',
    slug: `proof-${suffix}`,
  })
  await owner('/api/auth/organization/set-active', { organizationId: org.id })
  const session = await owner('/api/auth/get-session')
  assert(session.session.activeOrganizationId === org.id, 'Organization session was not retained')
  const created = await owner(
    '/api/connections',
    {
      name: 'Proof Redis',
      url: redisUrl,
      prefix: `durabull-api-proof-${suffix}`,
      allowSelfSignedCerts: options.allowSelfSignedCerts ?? false,
    },
    201
  )
  const connection = created.connection
  assert(connection.id, 'Missing connection id')
  await owner(`/api/c/${connection.id}/queues`)
  await owner(`/api/c/${connection.id}/queues`)
  const queuePath = `/api/c/${connection.id}/queues/proof`
  const added = await owner(`${queuePath}/jobs`, { name: 'proof', data: { step: 'created' } })
  const jobPath = `${queuePath}/jobs/${added.jobId}`
  assert((await owner(jobPath)).data.step === 'created', 'Job data did not round-trip')
  await owner(`${jobPath}/data`, { data: { step: 'updated' } })
  assert((await owner(jobPath)).data.step === 'updated', 'Job data update failed')
  await owner(`${queuePath}/pause`, {})
  assert((await owner(queuePath)).isPaused, 'Queue pause failed')
  await owner(`${queuePath}/resume`, {})
  assert(!(await owner(queuePath)).isPaused, 'Queue resume failed')
  await owner(`${jobPath}/retry`, {}, 409)
  const scanned = await owner(`/api/c/${connection.id}/queues/discovery?wait=true`, {})
  assert(
    scanned.indexed.confirmed > 0 && !scanned.lastError,
    'Queue discovery did not persist its result'
  )
  await owner(`${queuePath}/jobs/remove`, { jobIds: [added.jobId] })
  await owner(jobPath, undefined, 404)
  await outsider('/api/auth/sign-up/email', {
    name: 'Proof Outsider',
    email: `outsider-${suffix}@example.com`,
    password,
  })
  const otherOrg = await outsider('/api/auth/organization/create', {
    name: 'Other Organization',
    slug: `other-${suffix}`,
  })
  await outsider('/api/auth/organization/set-active', { organizationId: otherOrg.id })
  const [owned, hidden] = await Promise.all([
    owner('/api/connections'),
    outsider('/api/connections'),
  ])
  assert(
    owned.connections.some((entry: { id: string }) => entry.id === connection.id),
    'Owner cannot see own connection'
  )
  assert(hidden.connections.length === 0, 'Connection leaked across organizations')
  await outsider(`/api/connections/${connection.id}`, undefined, 404)
  const discovery = await requestProof(`${origin}/.well-known/oauth-protected-resource`)
  assert(discovery.ok, 'MCP discovery failed')
  const resource = (await discovery.json()) as { resource: string }
  assert(resource.resource === `${origin}/mcp`, 'MCP canonical resource changed')
  const missingBearer = await requestProof(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert(
    missingBearer.status === 401,
    `MCP missing-bearer response: expected 401, got ${missingBearer.status}: ${(await missingBearer.clone().text()).slice(0, 250)}`
  )
  const serviceAccount = await owner(
    '/api/service-accounts',
    { name: 'Proof Agent', scopes: ['mcp:discover', 'mcp:jobs:read'] },
    201
  )
  const token = serviceAccount.token
  assert(typeof token === 'string', 'Missing service account token')
  const result = await requestProof(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    signal: AbortSignal.timeout(20000),
  })
  assert(result.ok, `Authenticated MCP failed: ${result.status}`)
  const list = parseSseJson(await result.text()) as {
    result?: { tools: unknown[] }
    error?: unknown
  }
  assert(list.result?.tools.length, `MCP did not return its catalog: ${JSON.stringify(list.error)}`)
  const mcpCall = async (
    bearer: string,
    name: string,
    args: Record<string, unknown> = {},
    expectedStatus = 200
  ) => {
    const response = await requestProof(`${origin}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(20000),
    })
    assert(response.status === expectedStatus, `MCP ${name} HTTP status ${response.status}`)
    return parseSseJson(await response.text()) as {
      result?: { isError?: boolean; structuredContent?: Record<string, unknown> }
      error?: unknown
    }
  }
  const connections = await mcpCall(token, 'list_connections')
  assert(!connections.error && !connections.result?.isError, 'MCP connection read failed')
  assert(
    JSON.stringify(connections.result?.structuredContent).includes(connection.id),
    'MCP connection result omitted the owner connection'
  )
  const denied = await mcpCall(
    token,
    'pause_queue',
    { connectionId: connection.id, queueName: 'proof' },
    403
  )
  assert(denied.error || denied.result?.isError, 'MCP read token performed a write')

  const redirectUri = 'http://127.0.0.1:8765/callback'
  const client = await owner(
    '/api/auth/mcp/register',
    {
      redirect_uris: [redirectUri],
      client_name: 'Workers proof',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    201
  )
  const verifier = 'cloudflare-proof-verifier-with-at-least-43-characters'
  const authorize = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid mcp:discover mcp:jobs:read',
    state: 'proof-state',
    prompt: 'consent',
    resource: `${origin}/mcp`,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  const consentRedirect = await owner.request(`/api/auth/mcp/authorize?${authorize}`)
  assert(consentRedirect.status === 302, 'OAuth authorization did not redirect')
  const consentUrl = new URL(consentRedirect.headers.get('location')!, origin)
  assert(consentUrl.pathname === '/consent', 'OAuth consent URL changed')
  const consent = await owner('/api/auth/oauth2/consent', {
    accept: true,
    consent_code: consentUrl.searchParams.get('consent_code'),
  })
  const callback = new URL(consent.redirectURI)
  assert(callback.searchParams.get('state') === 'proof-state', 'OAuth state was lost')
  const exchange = await owner.request(
    '/api/auth/mcp/token',
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code')!,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${origin}/mcp`,
    })
  )
  assert(exchange.ok, `OAuth token exchange failed: ${exchange.status}`)
  const delegated = (await exchange.json()) as { access_token: string; scope: string }
  assert(!delegated.scope.includes('mcp:queues:pause'), 'OAuth granted unrequested write scope')
  const delegatedConnections = await mcpCall(delegated.access_token, 'list_connections')
  assert(
    !delegatedConnections.error && !delegatedConnections.result?.isError,
    'Delegated MCP request failed'
  )

  const timestamp = String(Math.floor(Date.now() / 1000))
  const rawBody = JSON.stringify({ type: 'url_verification', challenge: 'proof-challenge' })
  const signature = `v0=${createHmac('sha256', 'proof-signing-secret').update(`v0:${timestamp}:${rawBody}`).digest('hex')}`
  const slack = (body: string, stamp = timestamp) =>
    requestProof(`${origin}/api/slack/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': stamp,
        'x-slack-signature': signature,
      },
      body,
    })
  assert((await slack(rawBody)).ok, 'Valid Slack signature rejected')
  assert((await slack(rawBody + ' ')).status === 401, 'Tampered Slack body accepted')
  assert((await slack(rawBody, '1')).status === 401, 'Stale Slack signature accepted')
  await options.beforeSignOut?.(owner.request, connection.id)
  await owner('/api/auth/sign-out', {})
  await owner('/api/connections', undefined, 403)
  console.log(
    `PASS: real API signup/session/organization/Redis discovery, tenant isolation, MCP discovery/auth/catalog, queue mutations, OAuth PKCE/consent, MCP read/write permissions, Slack signatures, and sign-out inside ${options.runtimeName ?? 'Bun'}.`
  )
}
