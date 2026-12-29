import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  closeDb,
  eq,
  getDb,
  mcpAuditEvent,
  mcpPolicyBinding,
  mcpServiceAccount,
  member,
  oauthAccessToken,
  oauthApplication,
  organization,
  redisConnection,
  redisConnectionRepository,
  user,
} from '@durabull/dal'
import { env } from '@durabull/env'
import {
  MCP_LEGACY_PROTOCOL_VERSION as MCP_PROTOCOL_VERSION,
  MCP_TOOL_CATALOG,
  MCP_WRITE_TOOL_NAMES,
} from '@durabull/mcp'
import { MCP_JSON_RPC_VERSION, mcpHeaders, parseSseJson, postMcpJson } from '@durabull/mcp/testing'
import type { Hono } from 'hono'
import { createApiApp } from '../app'
import { drainBackgroundTasks } from '../lib/background-tasks'
import { DEFAULT_AUTHLESS_MCP_BEARER_TOKEN } from './auth/mcp-auth-config'
import { mountMcpIngress } from './mount'

const mutableEnv = env as {
  APP_BASE_URL?: string
  DURABULL_AUTHLESS?: boolean
  DURABULL_REDIS_URL_ENCRYPTION_KEY?: string
}

const originalAppBaseUrl = mutableEnv.APP_BASE_URL
const originalAuthless = mutableEnv.DURABULL_AUTHLESS
const originalPgliteDir = process.env.DURABULL_PGLITE_DIR
const originalRedisUrlEncryptionKey = mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY

const authlessAuthorization = `Bearer ${DEFAULT_AUTHLESS_MCP_BEARER_TOKEN}`
const mcpResource = 'http://localhost:3000/mcp'
const resourceMetadataUrl = 'http://localhost:3000/api/auth/.well-known/oauth-protected-resource'

const TEST_REDIS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

let tempPgliteDir = ''
let app: Hono

describe('api MCP ingress', () => {
  beforeEach(async () => {
    tempPgliteDir = await mkdtemp(join(tmpdir(), 'durabull-api-mcp-'))
    process.env.DURABULL_PGLITE_DIR = tempPgliteDir
    mutableEnv.APP_BASE_URL = 'http://localhost:3000'
    mutableEnv.DURABULL_AUTHLESS = true
    // The validated env object is a snapshot; changing process.env cannot update it.
    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = TEST_REDIS_ENCRYPTION_KEY
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))
  })

  afterEach(async () => {
    await closeDb()
    mutableEnv.APP_BASE_URL = originalAppBaseUrl
    mutableEnv.DURABULL_AUTHLESS = originalAuthless

    if (originalPgliteDir) {
      process.env.DURABULL_PGLITE_DIR = originalPgliteDir
    } else {
      delete process.env.DURABULL_PGLITE_DIR
    }

    mutableEnv.DURABULL_REDIS_URL_ENCRYPTION_KEY = originalRedisUrlEncryptionKey

    if (tempPgliteDir) {
      await rm(tempPgliteDir, { recursive: true, force: true })
      tempPgliteDir = ''
    }
  })

  const postMcp = (
    body: Parameters<typeof postMcpJson>[2],
    options?: Parameters<typeof postMcpJson>[3]
  ) =>
    postMcpJson((path, init) => Promise.resolve(app.request(path, init)), '/mcp', body, {
      authorization: authlessAuthorization,
      ...options,
    })

  it('returns 401 with WWW-Authenticate when bearer token is missing', async () => {
    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      { authorization: undefined }
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain(resourceMetadataUrl)
  })

  it('returns 401 for invalid bearer tokens', async () => {
    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      { authorization: 'Bearer not-a-real-token' }
    )

    expect(response.status).toBe(401)
  })

  it('accepts the deployment Origin when APP_BASE_URL has a trailing slash', async () => {
    mutableEnv.APP_BASE_URL = 'http://localhost:3000/'
    const ingress = await mountMcpIngress()
    const response = await ingress.request('/', {
      method: 'OPTIONS',
      headers: {
        host: 'localhost:3000',
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
      },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:3000')
  })

  it('rejects /mcp requests with invalid Host header', async () => {
    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      { host: 'attacker.example.com' }
    )

    expect(response.status).toBe(403)
  })

  it('exposes protected resource metadata on app origin', async () => {
    const response = await app.request('/.well-known/oauth-protected-resource')

    expect(response.status).toBe(200)
    const metadata = (await response.json()) as {
      resource?: string
      authorization_servers?: string[]
    }
    expect(metadata.resource).toBe('http://localhost:3000/mcp')
    expect(metadata.authorization_servers).toContain('http://localhost:3000/api/auth')
  })

  it('exposes MCP scopes in app-origin authorization server metadata', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const response = await app.request('/.well-known/oauth-authorization-server')
    expect(response.status).toBe(200)

    const metadata = (await response.json()) as {
      scopes_supported?: string[]
    }
    expect(metadata.scopes_supported).toBeDefined()
    expect(metadata.scopes_supported).toContain('mcp:discover')
    expect(metadata.scopes_supported).toContain('mcp:jobs:read')
    expect(metadata.scopes_supported).toContain('openid')
  })

  it('supports initialize, tools/list, and ping on one app instance', async () => {
    const initResponse = await postMcp({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    })

    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        method: 'notifications/initialized',
      },
      { sessionId: sessionId ?? undefined }
    )

    const listResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/list',
        params: {},
      },
      { sessionId: sessionId ?? undefined }
    )

    expect(listResponse.status).toBe(200)
    const listPayload = parseSseJson(await listResponse.text()) as {
      result?: { tools?: Array<{ name: string }> }
    }
    const toolNames = listPayload.result?.tools?.map((tool) => tool.name) ?? []
    expect(toolNames).toContain('ping')
    expect(toolNames).toContain('list_connections')
    expect(toolNames).toContain('list_queues')
    expect(toolNames).toContain('get_queue')
    expect(toolNames).toContain('list_jobs')
    expect(toolNames).toContain('get_job')
    expect(toolNames).toContain('get_job_logs')
    expect(toolNames).toContain('get_job_stacktraces')
    expect(toolNames).toContain('get_failure_events')
    expect(toolNames).toContain('resolve_alert_event')
    expect(toolNames).toContain('get_queue_metrics')
    expect(toolNames).toContain('get_workers')
    expect(toolNames).toContain('explain_job_failure')
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'get_connection_overview',
        'find_job',
        'list_scheduled_jobs',
        'get_scheduled_job',
        'get_redis_health',
        'get_alert_event',
        'get_alert_summary',
        'list_alert_rules',
        'get_alert_rule',
        'acknowledge_alert_event',
        'unacknowledge_alert_event',
        'snooze_alert_rule',
        'unsnooze_alert_rule',
        'retry_job',
        'promote_job',
        'pause_queue',
        'resume_queue',
      ])
    )
    const tools = listPayload.result?.tools ?? []
    for (const tool of tools as Array<{
      name: string
      description?: string
      annotations?: { readOnlyHint?: boolean }
      outputSchema?: unknown
    }>) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(40)
      expect(typeof tool.annotations?.readOnlyHint).toBe('boolean')
      if (tool.name !== 'ping') expect(tool.outputSchema).toBeDefined()
    }
    const byName = new Map(
      (tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>).map((tool) => [
        tool.name,
        tool,
      ])
    )
    expect(byName.get('get_queue')?.annotations?.readOnlyHint).toBe(true)
    expect(byName.get('resolve_alert_event')?.annotations?.readOnlyHint).toBe(false)
    expect(byName.get('pause_queue')?.annotations?.readOnlyHint).toBe(false)

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 3,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {},
        },
      },
      { sessionId: sessionId ?? undefined }
    )

    expect(callResponse.status).toBe(200)
    const callPayload = parseSseJson(await callResponse.text()) as {
      result?: { content?: Array<{ type: string; text?: string }> }
    }
    expect(callPayload.result?.content?.[0]?.text).toBe('pong')
  })

  it('returns 401 for expired OAuth access tokens', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const clientId = `test-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'mount-test',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const expiredToken = `expired-${crypto.randomUUID().slice(0, 8)}`
    const past = new Date(Date.now() - 60_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: expiredToken,
      refreshToken: `refresh-${expiredToken}`,
      accessTokenExpiresAt: past,
      refreshTokenExpiresAt: past,
      clientId,
      userId: null,
      scopes: 'mcp:discover openid',
      resource: mcpResource,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${expiredToken}` }
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('WWW-Authenticate')).toContain('invalid_token')
  })

  it('returns 403 for manually seeded OAuth tokens without mcp:discover', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const clientId = `test-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'mount-test',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const scopedToken = `scoped-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: scopedToken,
      refreshToken: `refresh-${scopedToken}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId: null,
      scopes: 'openid',
      resource: mcpResource,
      createdAt: new Date(),
      updatedAt: new Date(),
    })

    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${scopedToken}` }
    )

    expect(response.status).toBe(403)
  })

  it('returns 403 for tools requiring mcp:jobs:read when token only has mcp:discover', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `scope-user-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: 'Scope Test User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    const clientId = `scope-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'scope-test-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })

    const token = `scope-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'scope-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_connections',
          arguments: {
            pageSize: 10,
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(response.status).toBe(403)
    const denialBody = await response.text()
    expect(denialBody).toContain('insufficient_scope')
    expect(denialBody).toContain('mcp:jobs:read')
  })

  it('returns 403 for logs tools when token lacks mcp:logs:read scope', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `logs-user-${crypto.randomUUID().slice(0, 8)}`
    const orgId = `logs-org-${crypto.randomUUID().slice(0, 8)}`

    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: 'Logs Scope User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(organization).values({
      id: orgId,
      name: 'Logs Scope Org',
      slug: `logs-scope-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    const [connection] = await db
      .insert(redisConnection)
      .values({
        id: crypto.randomUUID(),
        name: 'Logs Scope Connection',
        url: 'redis://localhost:6379/3',
        isDefault: true,
        environment: 'development',
        prefix: 'bull',
        allowSelfSignedCerts: false,
        organizationId: orgId,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId,
      role: 'member',
      createdAt: now,
      updatedAt: now,
    })
    const clientId = `logs-scope-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'logs-scope-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const token = `logs-scope-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover mcp:jobs:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'logs-scope-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_job_logs',
          arguments: {
            connectionId: connection.id,
            queueName: 'emails',
            jobId: 'abc',
            pageSize: 10,
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(response.status).toBe(403)
    const denialBody = await response.text()
    expect(denialBody).toContain('insufficient_scope')
    expect(denialBody).toContain('mcp:logs:read')
  })

  it('returns 403 for failure tools when token lacks mcp:failures:read scope', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `failures-user-${crypto.randomUUID().slice(0, 8)}`
    const orgId = `failures-org-${crypto.randomUUID().slice(0, 8)}`

    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: 'Failures Scope User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(organization).values({
      id: orgId,
      name: 'Failures Scope Org',
      slug: `failures-scope-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    const [connection] = await db
      .insert(redisConnection)
      .values({
        id: crypto.randomUUID(),
        name: 'Failures Scope Connection',
        url: 'redis://localhost:6379/4',
        isDefault: true,
        environment: 'development',
        prefix: 'bull',
        allowSelfSignedCerts: false,
        organizationId: orgId,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId,
      role: 'member',
      createdAt: now,
      updatedAt: now,
    })
    const clientId = `failures-scope-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'failures-scope-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const token = `failures-scope-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover mcp:jobs:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'failures-scope-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_failure_events',
          arguments: {
            connectionId: connection.id,
            pageSize: 10,
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(response.status).toBe(403)
    const denialBody = await response.text()
    expect(denialBody).toContain('insufficient_scope')
    expect(denialBody).toContain('mcp:failures:read')
  })

  it('returns 403 for explain_job_failure when token lacks composite diagnostic scopes', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `diagnostics-user-${crypto.randomUUID().slice(0, 8)}`
    const orgId = `diagnostics-org-${crypto.randomUUID().slice(0, 8)}`

    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: 'Diagnostics Scope User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(organization).values({
      id: orgId,
      name: 'Diagnostics Scope Org',
      slug: `diagnostics-scope-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    const [connection] = await db
      .insert(redisConnection)
      .values({
        id: crypto.randomUUID(),
        name: 'Diagnostics Scope Connection',
        url: 'redis://localhost:6379/5',
        isDefault: true,
        environment: 'development',
        prefix: 'bull',
        allowSelfSignedCerts: false,
        organizationId: orgId,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId,
      role: 'member',
      createdAt: now,
      updatedAt: now,
    })
    const clientId = `diagnostics-scope-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'diagnostics-scope-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const token = `diagnostics-scope-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover mcp:jobs:read mcp:logs:read mcp:failures:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'diagnostics-scope-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const response = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'explain_job_failure',
          arguments: {
            connectionId: connection.id,
            queueName: 'emails',
            jobId: 'abc',
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(response.status).toBe(403)
    const denialBody = await response.text()
    expect(denialBody).toContain('insufficient_scope')
    expect(denialBody).toContain('mcp:diagnostics:read')
  })

  it('denies service-account tool calls without policy bindings', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const orgId = `org-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(organization).values({
      id: orgId,
      name: 'Service Account Org',
      slug: `service-account-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })

    const clientId = `svc-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'service-account-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'confidential',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const [serviceAccount] = await db
      .insert(mcpServiceAccount)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        name: 'svc-account',
        oauthClientId: clientId,
        disabled: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    expect(serviceAccount.id).toBeDefined()

    const token = `svc-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId: null,
      scopes: 'mcp:discover',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'svc-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {},
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )
    expect(callResponse.status).toBe(403)
  })

  it('fails closed when a disabled service-account client presents a user token', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `disabled-svc-user-${crypto.randomUUID().slice(0, 8)}`
    const orgId = `org-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: 'Disabled Service Account User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(organization).values({
      id: orgId,
      name: 'Disabled Service Account Org',
      slug: `disabled-service-account-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })

    const clientId = `disabled-svc-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'disabled-service-account-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'confidential',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(mcpServiceAccount).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      name: 'disabled-svc-account',
      oauthClientId: clientId,
      disabled: true,
      createdAt: now,
      updatedAt: now,
    })

    const token = `disabled-svc-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover mcp:jobs:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'disabled-svc-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_connections',
          arguments: { pageSize: 10 },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(callResponse.status).toBe(403)
    const denialBody = await callResponse.text()
    expect(denialBody).toContain('principal resolution failed')
  })

  it('allows service-account ping when a matching policy binding exists', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const orgId = `org-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(organization).values({
      id: orgId,
      name: 'Service Account Allowed Org',
      slug: `service-account-allowed-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })

    const clientId = `svc-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'service-account-allowed-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'confidential',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const [serviceAccount] = await db
      .insert(mcpServiceAccount)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        name: 'svc-account-allowed',
        oauthClientId: clientId,
        disabled: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    await db.insert(mcpPolicyBinding).values({
      id: crypto.randomUUID(),
      principalType: 'service_account',
      principalId: serviceAccount.id,
      organizationId: orgId,
      toolName: 'ping',
      scope: 'mcp:discover',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })

    const token = `svc-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId: null,
      scopes: 'mcp:discover',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'svc-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {},
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(callResponse.status).toBe(200)
    const callPayload = parseSseJson(await callResponse.text()) as {
      result?: { content?: Array<{ text?: string }> }
    }
    expect(callPayload.result?.content?.[0]?.text).toBe('pong')
  })

  it('denies explain_job_failure for service accounts missing a composite scope binding', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const orgId = `org-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(organization).values({
      id: orgId,
      name: 'Composite Scope Org',
      slug: `composite-scope-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })

    const clientId = `svc-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'composite-scope-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'confidential',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const [serviceAccount] = await db
      .insert(mcpServiceAccount)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        name: 'composite-scope-account',
        oauthClientId: clientId,
        disabled: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    await db.insert(mcpPolicyBinding).values({
      id: crypto.randomUUID(),
      principalType: 'service_account',
      principalId: serviceAccount.id,
      organizationId: orgId,
      toolName: 'explain_job_failure',
      scope: 'mcp:diagnostics:read',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })

    const token = `svc-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId: null,
      scopes: 'mcp:discover mcp:diagnostics:read mcp:jobs:read mcp:logs:read mcp:failures:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'composite-scope-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'explain_job_failure',
          arguments: {
            connectionId: crypto.randomUUID(),
            queueName: 'emails',
            jobId: 'job-1',
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )

    expect(callResponse.status).toBe(403)
    const denialBody = await callResponse.text()
    expect(denialBody).toContain('policy_denied')
  })

  it('denies delegated-user tool calls when connection is outside membership boundary', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `user-${crypto.randomUUID().slice(0, 8)}`
    const memberOrgId = `org-${crypto.randomUUID().slice(0, 8)}`
    const otherOrgId = `org-${crypto.randomUUID().slice(0, 8)}`

    await db.insert(organization).values([
      {
        id: memberOrgId,
        name: 'Member Org',
        slug: `member-org-${crypto.randomUUID().slice(0, 8)}`,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherOrgId,
        name: 'Other Org',
        slug: `other-org-${crypto.randomUUID().slice(0, 8)}`,
        createdAt: now,
        updatedAt: now,
      },
    ])
    await db.insert(user).values({
      id: userId,
      email: `user-${crypto.randomUUID().slice(0, 8)}@example.com`,
      emailVerified: true,
      name: 'MCP Delegated User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: memberOrgId,
      userId,
      role: 'member',
      createdAt: now,
      updatedAt: now,
    })
    const [otherConnection] = await db
      .insert(redisConnection)
      .values({
        id: crypto.randomUUID(),
        name: 'Other Connection',
        url: 'redis://localhost:6379/1',
        isDefault: true,
        environment: 'development',
        prefix: 'bull',
        allowSelfSignedCerts: false,
        organizationId: otherOrgId,
        createdAt: now,
        updatedAt: now,
      })
      .returning()

    const clientId = `delegated-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'delegated-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const token = `delegated-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'delegated-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {
            connectionId: otherConnection.id,
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )
    expect(callResponse.status).toBe(403)
  })

  it('returns paginated list_connections results for delegated users', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const userId = `user-${crypto.randomUUID().slice(0, 8)}`
    const orgId = `org-${crypto.randomUUID().slice(0, 8)}`

    await db.insert(organization).values({
      id: orgId,
      name: 'Delegated List Org',
      slug: `delegated-list-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(user).values({
      id: userId,
      email: `list-user-${crypto.randomUUID().slice(0, 8)}@example.com`,
      emailVerified: true,
      name: 'List User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId,
      role: 'member',
      createdAt: now,
      updatedAt: now,
    })
    await db.insert(redisConnection).values([
      {
        id: crypto.randomUUID(),
        name: 'Conn A',
        url: 'redis://localhost:6379/0',
        isDefault: true,
        environment: 'development',
        prefix: 'bull',
        allowSelfSignedCerts: false,
        organizationId: orgId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: crypto.randomUUID(),
        name: 'Conn B',
        url: 'redis://localhost:6379/1',
        isDefault: false,
        environment: 'staging',
        prefix: 'bull',
        allowSelfSignedCerts: false,
        organizationId: orgId,
        createdAt: now,
        updatedAt: now,
      },
    ])

    const clientId = `delegated-list-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'delegated-list-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const token = `delegated-list-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes: 'mcp:discover mcp:jobs:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'delegated-list-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const firstCall = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_connections',
          arguments: {
            pageSize: 1,
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )
    expect(firstCall.status).toBe(200)
    const firstPayload = parseSseJson(await firstCall.text()) as {
      result?: { content?: Array<{ text?: string }> }
    }
    const firstResult = JSON.parse(firstPayload.result?.content?.[0]?.text ?? '{}') as {
      connections?: Array<{ name: string }>
      nextCursor?: string | null
    }
    expect(firstResult.connections?.length).toBe(1)
    expect(firstResult.nextCursor).toBeDefined()

    const secondCall = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 3,
        method: 'tools/call',
        params: {
          name: 'list_connections',
          arguments: {
            pageSize: 1,
            cursor: firstResult.nextCursor,
          },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )
    expect(secondCall.status).toBe(200)
    const secondPayload = parseSseJson(await secondCall.text()) as {
      result?: { content?: Array<{ text?: string }> }
    }
    const secondResult = JSON.parse(secondPayload.result?.content?.[0]?.text ?? '{}') as {
      connections?: Array<{ name: string }>
    }
    expect(secondResult.connections?.length).toBe(1)
  })

  it('allows service-account list_connections with matching scope and policy binding', async () => {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const orgId = `org-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(organization).values({
      id: orgId,
      name: 'Service Account List Org',
      slug: `service-account-list-org-${crypto.randomUUID().slice(0, 8)}`,
      createdAt: now,
      updatedAt: now,
    })
    await redisConnectionRepository.create({
      name: 'Service Account Conn',
      url: 'redis://localhost:6379/2',
      isDefault: true,
      environment: 'development',
      prefix: 'bull',
      allowSelfSignedCerts: false,
      organizationId: orgId,
    })

    const clientId = `svc-list-client-${crypto.randomUUID().slice(0, 8)}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'service-account-list-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'confidential',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const [serviceAccount] = await db
      .insert(mcpServiceAccount)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        name: 'svc-list-account',
        oauthClientId: clientId,
        disabled: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    await db.insert(mcpPolicyBinding).values({
      id: crypto.randomUUID(),
      principalType: 'service_account',
      principalId: serviceAccount.id,
      organizationId: orgId,
      toolName: 'list_connections',
      scope: 'mcp:jobs:read',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })

    const token = `svc-list-token-${crypto.randomUUID().slice(0, 8)}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId: null,
      scopes: 'mcp:discover mcp:jobs:read',
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'svc-list-test', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    const callResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_connections',
          arguments: { pageSize: 10 },
        },
      },
      { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }
    )
    expect(callResponse.status).toBe(200)
    const payload = parseSseJson(await callResponse.text()) as {
      result?: { content?: Array<{ text?: string }> }
    }
    const parsed = JSON.parse(payload.result?.content?.[0]?.text ?? '{}') as {
      connections?: Array<{ name: string }>
    }
    expect(parsed.connections?.map((connection) => connection.name)).toContain(
      'Service Account Conn'
    )
  })

  it('does not treat GET /mcp as SPA static fallback when web build is absent', async () => {
    const response = await app.request('/mcp', {
      method: 'GET',
      headers: {
        ...mcpHeaders('localhost:3000', undefined, authlessAuthorization),
      },
    })

    expect(response.headers.get('content-type')).not.toContain('text/html')
    expect(response.status).toBe(405)
  })

  /** Seeds a delegated user, org, connection, and OAuth token with the given scopes. */
  async function seedDelegatedToken(scopes: string) {
    mutableEnv.DURABULL_AUTHLESS = false
    await closeDb()
    ;({ app } = await createApiApp({ enableLogging: false }))

    const db = await getDb()
    const now = new Date()
    const suffix = crypto.randomUUID().slice(0, 8)
    const userId = `seed-user-${suffix}`
    const orgId = `seed-org-${suffix}`
    await db.insert(user).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: 'Seed User',
      createdAt: now,
      updatedAt: now,
      image: null,
      lastSignInAt: null,
    })
    await db.insert(organization).values({
      id: orgId,
      name: 'Seed Org',
      slug: `seed-org-${suffix}`,
      createdAt: now,
      updatedAt: now,
    })
    // Created through the repository so the URL is encrypted like production rows.
    const connection = await redisConnectionRepository.create({
      name: 'Seed Connection',
      url: 'redis://localhost:6379/7',
      isDefault: true,
      environment: 'development',
      prefix: 'bull',
      allowSelfSignedCerts: false,
      organizationId: orgId,
    })
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId,
      role: 'member',
      createdAt: now,
      updatedAt: now,
    })
    const clientId = `seed-client-${suffix}`
    await db.insert(oauthApplication).values({
      id: crypto.randomUUID(),
      name: 'seed-client',
      clientId,
      redirectUrls: 'http://127.0.0.1/callback',
      type: 'public',
      disabled: false,
      createdAt: now,
      updatedAt: now,
    })
    const token = `seed-token-${suffix}`
    const future = new Date(Date.now() + 3600_000)
    await db.insert(oauthAccessToken).values({
      id: crypto.randomUUID(),
      accessToken: token,
      refreshToken: `refresh-${token}`,
      accessTokenExpiresAt: future,
      refreshTokenExpiresAt: future,
      clientId,
      userId,
      scopes,
      resource: mcpResource,
      createdAt: now,
      updatedAt: now,
    })

    const initResponse = await postMcp(
      {
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'seed', version: '1.0.0' },
        },
      },
      { authorization: `Bearer ${token}` }
    )
    expect(initResponse.status).toBe(200)
    const sessionId = initResponse.headers.get('mcp-session-id')
    expect(sessionId).toBeNull()

    return {
      connectionId: connection.id,
      setRole: (role: string) => db.update(member).set({ role }).where(eq(member.userId, userId)),
      token,
      call: (body: Parameters<typeof postMcpJson>[2]) =>
        postMcp(body, { authorization: `Bearer ${token}`, sessionId: sessionId ?? undefined }),
    }
  }

  it('authorizes modern per-request discovery, data reads, and scope step-up without initialize', async () => {
    const { token, connectionId } = await seedDelegatedToken('mcp:discover mcp:jobs:read')
    const modern = async (method: string, params: Record<string, unknown>) => {
      const response = await app.request('/mcp', {
        method: 'POST',
        headers: {
          ...mcpHeaders('localhost:3000', undefined, `Bearer ${token}`),
          'Mcp-Protocol-Version': '2026-07-28',
          'Mcp-Method': method,
          ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 22,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'modern-api-test', version: '1.0.0' },
            },
          },
        }),
      })
      return response
    }
    const discovery = await modern('server/discover', {})
    expect(discovery.status).toBe(200)
    expect(discovery.headers.get('mcp-session-id')).toBeNull()
    const read = await modern('tools/call', { name: 'list_connections', arguments: {} })
    expect(read.status).toBe(200)
    expect(read.headers.get('cache-control')).toBe('no-store')
    expect(await read.text()).toContain(connectionId)
    const write = await modern('tools/call', {
      name: 'retry_job',
      arguments: { connectionId, queueName: 'q', jobId: 'j' },
    })
    expect(write.status).toBe(403)
    expect(write.headers.get('www-authenticate')).toContain('scope="mcp:discover mcp:jobs:retry"')
  })

  it('denies write tools to tokens that hold only the read bundle', async () => {
    const { connectionId, call } = await seedDelegatedToken(
      'mcp:discover mcp:jobs:read mcp:logs:read mcp:failures:read mcp:diagnostics:read'
    )

    const denials: Array<[string, Record<string, unknown>, string]> = [
      ['resolve_alert_event', { connectionId, eventId: 'e1' }, 'mcp:failures:write'],
      ['snooze_alert_rule', { connectionId, ruleId: 'r1', minutes: 5 }, 'mcp:failures:write'],
      ['retry_job', { connectionId, queueName: 'q', jobId: 'j' }, 'mcp:jobs:retry'],
      ['promote_job', { connectionId, queueName: 'q', jobId: 'j' }, 'mcp:jobs:promote'],
      ['pause_queue', { connectionId, queueName: 'q' }, 'mcp:queues:pause'],
    ]
    let id = 10
    for (const [name, args, scope] of denials) {
      const response = await call({
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: id++,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      expect(response.status).toBe(403)
      const body = await response.text()
      expect(body).toContain('insufficient_scope')
      expect(body).toContain(scope)
      expect(response.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
      expect(response.headers.get('www-authenticate')).toContain(scope)
    }
  })

  it('refuses every write tool to a viewer, whatever the token was granted', async () => {
    const scopes = [...new Set(MCP_TOOL_CATALOG.flatMap((tool) => tool.requiredScopes))]
    const { connectionId, setRole, call } = await seedDelegatedToken(scopes.join(' '))
    let id = 10
    const callTool = (name: string, args: Record<string, unknown> = {}) =>
      call({
        jsonrpc: MCP_JSON_RPC_VERSION,
        id: id++,
        method: 'tools/call',
        params: { name, arguments: { connectionId, ...args } },
      })

    // The token was issued while its owner was a member.
    expect(await (await callTool('snooze_alert_rule')).text()).not.toContain('read_only_role')
    await setRole('viewer')
    for (const name of MCP_WRITE_TOOL_NAMES) {
      const response = await callTool(name)
      expect([name, response.status]).toEqual([name, 403])
      expect(await response.text()).toContain('read_only_role')
    }
    const read = await callTool('list_connections')
    expect(read.status).toBe(200)
    expect(await read.text()).toContain(connectionId)

    // Every refused change carries what the activity log shows; reading carries nothing.
    await drainBackgroundTasks()
    const audit = await (await getDb()).select().from(mcpAuditEvent)
    const refused = audit.filter((event) => event.actorName && !event.granted)
    expect(refused.map((event) => event.toolName).sort()).toEqual([...MCP_WRITE_TOOL_NAMES].sort())
    for (const event of refused) {
      expect(event).toMatchObject({
        actorName: 'Seed User',
        clientName: 'seed-client',
        connectionName: 'Seed Connection',
        organizationId: expect.stringContaining('seed-org-'),
      })
    }
    for (const event of audit.filter((event) => event.toolName === 'list_connections')) {
      expect(event.actorName).toBeNull()
    }

    await setRole('member')
    expect(await (await callTool('snooze_alert_rule')).text()).not.toContain('read_only_role')
  })

  it('refuses a viewer’s write tool that names no connection', async () => {
    const { setRole, call } = await seedDelegatedToken('mcp:discover mcp:queues:pause')
    await setRole('viewer')
    const response = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 11,
      method: 'tools/call',
      params: { name: 'pause_queue', arguments: { queueName: 'q' } },
    })
    const body = await response.text()
    expect(response.status === 403 || body.includes('isError') || body.includes('error')).toBe(true)
    expect(body).toContain('connectionId')
  })

  it('opens a data-free view with discovery scope but requires data scopes for the subsequent read', async () => {
    const { connectionId, call } = await seedDelegatedToken('mcp:discover')
    const args = { connectionId, queueName: 'email' }
    const display = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 2,
      method: 'tools/call',
      params: { name: 'render_ui', arguments: { toolName: 'get_queue', arguments: args } },
    })
    expect(display.status).toBe(200)
    expect(parseSseJson(await display.text())).toMatchObject({
      result: { structuredContent: { toolName: 'get_queue', arguments: args } },
    })
    const read = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 3,
      method: 'tools/call',
      params: { name: 'get_queue', arguments: args },
    })
    expect(read.status).toBe(403)
    expect(await read.text()).toContain('insufficient_scope')
    const invalid = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 4,
      method: 'tools/call',
      params: {
        name: 'render_ui',
        arguments: { toolName: 'get_queue', arguments: { connectionId } },
      },
    })
    expect(parseSseJson(await invalid.text())).toMatchObject({ result: { isError: true } })
  })

  it('authorizes resources/read through the policy engine and fails closed on unknown URIs', async () => {
    const { connectionId, call } = await seedDelegatedToken('mcp:discover mcp:jobs:read')

    const serverResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 2,
      method: 'resources/read',
      params: { uri: 'durabull://server' },
    })
    expect(serverResponse.status).toBe(200)
    const serverPayload = parseSseJson(await serverResponse.text()) as {
      result?: { contents?: Array<{ text?: string }> }
    }
    const serverInfo = JSON.parse(serverPayload.result?.contents?.[0]?.text ?? '{}') as {
      grantedScopes?: string[]
      principalType?: string
    }
    expect(serverInfo.principalType).toBe('delegated_user')
    expect(serverInfo.grantedScopes).toEqual(['mcp:discover', 'mcp:jobs:read'])

    const appResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 20,
      method: 'resources/read',
      params: { uri: 'ui://durabull/queue-explorer-v2.html' },
    })
    expect(appResponse.status).toBe(200)
    expect(await appResponse.text()).toContain('text/html;profile=mcp-app')

    const unknownApp = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 21,
      method: 'resources/read',
      params: { uri: 'ui://durabull/arbitrary.html' },
    })
    expect(unknownApp.status).toBe(400)

    const queuesResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 3,
      method: 'resources/read',
      params: { uri: `durabull://connections/${connectionId}/queues` },
    })
    expect(queuesResponse.status).toBe(200)
    const queuesPayload = parseSseJson(await queuesResponse.text()) as {
      result?: { contents?: Array<{ text?: string }> }
    }
    const queues = JSON.parse(queuesPayload.result?.contents?.[0]?.text ?? '{}') as {
      connectionId?: string
      queues?: unknown[]
    }
    expect(queues.connectionId).toBe(connectionId)
    expect(queues.queues).toEqual([])

    const alertsResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 4,
      method: 'resources/read',
      params: { uri: `durabull://connections/${connectionId}/alerts` },
    })
    expect(alertsResponse.status).toBe(403)
    expect(await alertsResponse.text()).toContain('mcp:failures:read')

    const unknownResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 5,
      method: 'resources/read',
      params: { uri: `durabull://connections/${connectionId}/redis-keys` },
    })
    expect(unknownResponse.status).toBe(400)
    expect(await unknownResponse.text()).toContain('unknown resource URI')
  })

  it('serves prompts and returns structured results for catalog tools', async () => {
    const { connectionId, call } = await seedDelegatedToken('mcp:discover mcp:jobs:read')

    const promptResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 2,
      method: 'prompts/get',
      params: {
        name: 'connection_health_check',
        arguments: { connectionId },
      },
    })
    expect(promptResponse.status).toBe(200)
    const promptPayload = parseSseJson(await promptResponse.text()) as {
      result?: { messages?: Array<{ content: { text?: string } }> }
    }
    expect(promptPayload.result?.messages?.[0]?.content.text).toContain('get_connection_overview')

    const listResponse = await call({
      jsonrpc: MCP_JSON_RPC_VERSION,
      id: 3,
      method: 'tools/call',
      params: { name: 'list_connections', arguments: { pageSize: 5 } },
    })
    expect(listResponse.status).toBe(200)
    const listPayload = parseSseJson(await listResponse.text()) as {
      result?: {
        isError?: boolean
        structuredContent?: { connections?: Array<{ id: string; name: string }> }
      }
      error?: unknown
    }
    expect(listPayload.error).toBeUndefined()
    expect(listPayload.result?.isError).toBeUndefined()
    expect(listPayload.result?.structuredContent?.connections?.[0]?.name).toBe('Seed Connection')
  })
})
