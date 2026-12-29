import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { AnalyticsEvents } from '../events'
import {
  captureAnonymousServerEvent,
  captureMcpAnalyticsServerEvent,
  captureUserServerEvent,
  captureVisitorServerEvent,
  ingestTelemetryCollectBatch,
} from './capture'
import {
  signTelemetryCollectBody,
  TELEMETRY_COLLECT_SIGNATURE_HEADER,
  TELEMETRY_COLLECT_TIMESTAMP_HEADER,
} from './collect-auth'
import {
  configureServerAnalytics,
  resetServerAnalyticsForTests,
  type ServerAnalyticsOptions,
} from './config'
import { hashIdentifiedOrganizationDistinctId } from './identifiers'

const HMAC_SECRET = 'test-hmac-secret'

const baseRuntime = {
  authless: false,
  env_connections: false,
  environment: 'production',
  persistence: 'postgres',
  stateless: false,
  deployment: 'cloud',
  distribution: 'cloud',
  release_channel: 'docker',
  api_version: '1.45.0',
} as const

function configure(overrides: Partial<ServerAnalyticsOptions> = {}): void {
  const {
    collectSigningSecret = null,
    hmacSecret = HMAC_SECRET,
    durabullTelemetryPosthogHost = 'https://us.i.posthog.com',
    appPosthogHost = 'https://us.i.posthog.com',
    cloudCollectUrl = 'https://app.durabull.io/api/telemetry/collect',
    ...rest
  } = overrides

  configureServerAnalytics({
    enabled: true,
    collectEnabled: true,
    dedupeIdentifiedPosthogEvents: false,
    disclosureUrl: 'https://durabull.io/privacy',
    collectSigningSecret,
    hmacSecret,
    durabullTelemetryPosthogKey: 'phc_durabull',
    durabullTelemetryPosthogHost,
    appPosthogKey: 'phc_app',
    appPosthogHost,
    cloudCollectUrl,
    getRuntimeContext: () => ({ ...baseRuntime }),
    resolveAnonymousInstanceId: async () => 'anon-instance-id',
    ...rest,
  })
}

const originalFetch = globalThis.fetch

const COLLECT_CLIENT_RUNTIME = {
  authless: false,
  env_connections: false,
  environment: 'production',
  persistence: 'postgres',
  stateless: false,
}

function captureFetchBodies(): { bodies: unknown[]; restore: () => void } {
  const bodies: unknown[] = []
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body ?? '{}')))
    return new Response(null, { status: 200 })
  }) as typeof fetch
  return {
    bodies,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

function captureFetchCalls(): {
  calls: Array<{ url: string; init: RequestInit | undefined }>
  restore: () => void
} {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return new Response(null, { status: 200 })
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

describe('captureAnonymousServerEvent timestamp clamping', () => {
  beforeEach(() => {
    resetServerAnalyticsForTests()
    configure()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  it('clamps stale client timestamps on direct anonymous capture', async () => {
    const { bodies, restore } = captureFetchBodies()
    const before = Date.now()

    await captureAnonymousServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      timestamp: '2000-01-01T00:00:00.000Z',
    })

    restore()
    const after = Date.now()

    expect(bodies).toHaveLength(1)
    const batch = (bodies[0] as { batch: Array<{ timestamp: string }> }).batch
    expect(batch).toHaveLength(1)
    const stamped = new Date(batch[0].timestamp).getTime()
    expect(stamped).toBeGreaterThanOrEqual(before)
    expect(stamped).toBeLessThanOrEqual(after)
  })

  it('clamps future client timestamps outside the skew window', async () => {
    const { bodies, restore } = captureFetchBodies()
    const before = Date.now()
    const future = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString()

    await captureAnonymousServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      timestamp: future,
    })

    restore()
    const after = Date.now()

    const batch = (bodies[0] as { batch: Array<{ timestamp: string }> }).batch
    const stamped = new Date(batch[0].timestamp).getTime()
    expect(stamped).toBeGreaterThanOrEqual(before)
    expect(stamped).toBeLessThanOrEqual(after)
  })

  it('clamps invalid timestamp strings to server time', async () => {
    const { bodies, restore } = captureFetchBodies()
    const before = Date.now()

    await captureAnonymousServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      timestamp: 'not-a-timestamp',
    })

    restore()
    const after = Date.now()

    const batch = (bodies[0] as { batch: Array<{ timestamp: string }> }).batch
    const stamped = new Date(batch[0].timestamp).getTime()
    expect(stamped).toBeGreaterThanOrEqual(before)
    expect(stamped).toBeLessThanOrEqual(after)
  })
})

describe('ingestTelemetryCollectBatch timestamp clamping', () => {
  beforeEach(() => {
    resetServerAnalyticsForTests()
    configure()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  it('clamps client timestamps far outside the accepted skew window', async () => {
    const { bodies, restore } = captureFetchBodies()
    const before = Date.now()

    const result = await ingestTelemetryCollectBatch({
      instanceId: 'instance-1234567890',
      clientRuntime: COLLECT_CLIENT_RUNTIME,
      events: [
        {
          event: AnalyticsEvents.MCP_TOOL_CALLED,
          properties: { tool_name: 'list_jobs', response_class: 'success' },
          sessionId: 'session-1',
          timestamp: '2000-01-01T00:00:00.000Z',
        },
      ],
    })

    restore()
    const after = Date.now()

    expect(result.ok).toBe(true)
    const batch = (bodies[0] as { batch: Array<{ timestamp: string }> }).batch
    const stamped = new Date(batch[0].timestamp).getTime()
    expect(stamped).toBeGreaterThanOrEqual(before)
    expect(stamped).toBeLessThanOrEqual(after)
  })

  it('preserves recent client timestamps within the skew window', async () => {
    const { bodies, restore } = captureFetchBodies()
    const recent = new Date(Date.now() - 60_000).toISOString()

    await ingestTelemetryCollectBatch({
      instanceId: 'instance-1234567890',
      clientRuntime: COLLECT_CLIENT_RUNTIME,
      events: [
        {
          event: AnalyticsEvents.MCP_TOOL_CALLED,
          properties: { tool_name: 'list_jobs', response_class: 'success' },
          sessionId: 'session-1',
          timestamp: recent,
        },
      ],
    })

    restore()

    const batch = (bodies[0] as { batch: Array<{ timestamp: string }> }).batch
    expect(batch[0].timestamp).toBe(recent)
  })
})

describe('ingestTelemetryCollectBatch deployment stamping', () => {
  beforeEach(() => {
    resetServerAnalyticsForTests()
    configure()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  type IngestedProperties = Record<string, unknown>

  async function ingestOne(input: {
    clientRuntime: Parameters<typeof ingestTelemetryCollectBatch>[0]['clientRuntime']
    properties?: Record<string, unknown>
  }): Promise<IngestedProperties> {
    const { bodies, restore } = captureFetchBodies()
    const result = await ingestTelemetryCollectBatch({
      instanceId: 'instance-1234567890',
      clientRuntime: input.clientRuntime,
      events: [
        {
          event: AnalyticsEvents.INSTANCE_ACTIVE,
          properties: input.properties ?? {},
          sessionId: 'instance-heartbeat',
        },
      ],
    })
    restore()
    expect(result.ok).toBe(true)
    return (bodies[0] as { batch: Array<{ properties: IngestedProperties }> }).batch[0].properties
  }

  const oldRuntime = {
    authless: false,
    env_connections: false,
    environment: 'production',
    persistence: 'postgres',
    stateless: false,
  }

  it('stamps forwarded batches as self_hosted even when the sender claims cloud', async () => {
    const properties = await ingestOne({
      // A sender cannot claim Cloud through its runtime or its event properties.
      clientRuntime: { ...oldRuntime, distribution: 'cloud' },
      properties: { deployment: 'cloud', distribution: 'cloud' },
    })

    expect(properties.deployment).toBe('self_hosted')
    expect(properties.distribution).toBe('unknown')
  })

  it('keeps the reported distribution, release channel and version from a current install', async () => {
    const properties = await ingestOne({
      clientRuntime: {
        ...oldRuntime,
        distribution: 'desktop',
        release_channel: 'desktop',
        api_version: '1.45.0',
      },
    })

    expect(properties).toMatchObject({
      deployment: 'self_hosted',
      distribution: 'desktop',
      release_channel: 'desktop',
      api_version: '1.45.0',
    })
  })

  it('reports unknown distribution for older installs and keeps a browser release channel', async () => {
    const properties = await ingestOne({
      clientRuntime: oldRuntime,
      properties: { release_channel: 'stable' },
    })

    expect(properties).toMatchObject({
      deployment: 'self_hosted',
      distribution: 'unknown',
      release_channel: 'stable',
    })
  })
})

describe('captureMcpAnalyticsServerEvent coalescing', () => {
  beforeEach(() => {
    resetServerAnalyticsForTests()
    configure()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  it('surfaces upstream rejection and invalid properties to the MCP queue', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch
    await expect(
      captureMcpAnalyticsServerEvent({
        event: AnalyticsEvents.MCP_RPC_COMPLETED,
        properties: { mcp_method: 'tools/call' },
        includeAnonymous: false,
        identifiedDistinctId: 'hashed-user',
      })
    ).rejects.toThrow('MCP analytics upstream rejected batch')
    await expect(
      captureMcpAnalyticsServerEvent({
        event: AnalyticsEvents.MCP_RPC_COMPLETED,
        properties: { access_token: 'secret' },
        includeAnonymous: false,
        identifiedDistinctId: 'hashed-user',
      })
    ).rejects.toThrow('MCP analytics validation failed')
    configure({ collectEnabled: false, collectSigningSecret: 'secret' })
    await expect(
      captureMcpAnalyticsServerEvent({
        event: AnalyticsEvents.MCP_RPC_COMPLETED,
        properties: {},
        includeAnonymous: true,
        anonymousInstanceId: 'instance',
        sessionId: 'session',
      })
    ).rejects.toThrow('Telemetry cloud collector rejected batch')
  })

  it('retains client attribution and outcome properties through the PostHog batch payload', async () => {
    const { bodies } = captureFetchBodies()
    await captureMcpAnalyticsServerEvent({
      event: AnalyticsEvents.MCP_RPC_COMPLETED,
      properties: {
        mcp_method: 'tools/call',
        tool_name: 'get_job',
        mcp_client_family: 'codex',
        mcp_client_key: 'hashed-client',
        mcp_principal_key: 'hashed-principal',
        mcp_connection_key: 'hashed-connection',
        mcp_request_key: 'hashed-request',
        http_status: 200,
        duration_ms: 12,
        rpc_error_code: -32602,
        success: false,
      },
      includeAnonymous: false,
      identifiedDistinctId: 'hashed-user',
      organizationId: 'org',
    })
    const batch = (
      bodies[0] as { batch: Array<{ event: string; properties: Record<string, unknown> }> }
    ).batch
    expect(batch[0]).toMatchObject({
      event: AnalyticsEvents.MCP_RPC_COMPLETED,
      properties: {
        distinct_id: 'hashed-user',
        mcp_client_family: 'codex',
        mcp_client_key: 'hashed-client',
        mcp_request_key: 'hashed-request',
        http_status: 200,
        rpc_error_code: -32602,
        success: false,
        $groups: { organization: hashIdentifiedOrganizationDistinctId('org', HMAC_SECRET) },
      },
    })
  })

  it('retains the canonical MCP contract in the actual PostHog batch', async () => {
    resetServerAnalyticsForTests()
    configure({ appPosthogKey: 'phc_durabull' })
    const { bodies, restore } = captureFetchBodies()
    const properties = {
      $mcp_source: 'posthog_mcp_analytics',
      $session_id: `ses_${'a'.repeat(32)}`,
      $mcp_listed_tool_names: ['get_job', 'list_jobs'],
      $mcp_client_name: 'Codex',
      $mcp_client_user_agent: 'Codex/1.2',
      $mcp_vendor_client: 'codex',
      $mcp_protocol_version: '2026-07-28',
      $mcp_server_name: 'Durabull',
      $mcp_server_version: '1.0',
    }
    try {
      await captureMcpAnalyticsServerEvent({
        event: '$mcp_tools_list',
        properties,
        includeAnonymous: false,
        identifiedDistinctId: 'hashed-user',
        organizationId: 'org',
      })
      const batch = (
        bodies[0] as { batch: Array<{ event: string; properties: Record<string, unknown> }> }
      ).batch
      expect(batch[0]).toMatchObject({
        event: '$mcp_tools_list',
        properties: {
          ...properties,
          distinct_id: 'hashed-user',
          $process_person_profile: true,
          $groups: { organization: hashIdentifiedOrganizationDistinctId('org', HMAC_SECRET) },
        },
      })
    } finally {
      restore()
    }
  })

  it.each([
    true,
    false,
  ])('uses app organization IDs only in identified captures (collectEnabled=%s)', async (collectEnabled) => {
    configure({ collectEnabled, collectSigningSecret: 'test-signing-secret' })
    const { calls, restore } = captureFetchCalls()
    try {
      await captureMcpAnalyticsServerEvent({
        event: '$mcp_tools_list',
        properties: { $mcp_server_name: 'durabull-mcp' },
        includeAnonymous: true,
        anonymousInstanceId: 'anon-instance',
        sessionId: 'session-1',
        identifiedDistinctId: 'app-user-123',
        identifiedOrganizationGroup: 'app-org-123',
      })
      const bodies = calls.map((call) => JSON.parse(String(call.init?.body)))
      expect(bodies).toHaveLength(2)
      const app = bodies.find((body) => body.api_key === 'phc_app')
      expect(app.batch).toHaveLength(1)
      expect(app.batch[0].properties).toMatchObject({
        distinct_id: 'app-user-123',
        $groups: { organization: 'app-org-123' },
        $process_person_profile: true,
      })
      const anonymous = bodies.find((body) => body !== app)
      expect(JSON.stringify(anonymous)).not.toContain('app-user-123')
      expect(JSON.stringify(anonymous)).not.toContain('app-org-123')
    } finally {
      restore()
    }
  })

  it('coalesces anonymous and identified captures into one batch request when targets match', async () => {
    resetServerAnalyticsForTests()
    configure({ appPosthogKey: 'phc_durabull' })
    const { bodies, restore } = captureFetchBodies()

    await captureMcpAnalyticsServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      includeAnonymous: true,
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      identifiedDistinctId: 'hashed-user-1',
      organizationId: 'org-1',
    })

    restore()

    expect(bodies).toHaveLength(1)
    const batch = (bodies[0] as { batch: Array<{ properties: Record<string, unknown> }> }).batch
    expect(batch).toHaveLength(2)
    expect(batch.some((event) => event.properties.$process_person_profile === false)).toBe(true)
    expect(batch.some((event) => event.properties.$process_person_profile === true)).toBe(true)
    const identifiedEvent = batch.find((event) => event.properties.$process_person_profile === true)
    expect(identifiedEvent?.properties.$groups).toEqual({
      organization: hashIdentifiedOrganizationDistinctId('org-1', HMAC_SECRET),
    })
  })

  it('sends separate batch requests when identified telemetry uses a different project key', async () => {
    resetServerAnalyticsForTests()
    configure({ appPosthogKey: 'phc_different_app_project' })
    const { bodies, restore } = captureFetchBodies()

    await captureMcpAnalyticsServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      includeAnonymous: true,
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      identifiedDistinctId: 'hashed-user-1',
      organizationId: 'org-1',
    })

    restore()

    expect(bodies).toHaveLength(2)
    expect(bodies.every((body) => (body as { batch: Array<unknown> }).batch.length === 1)).toBe(
      true
    )
  })

  it('sends an identified event without a person profile when asked', async () => {
    resetServerAnalyticsForTests()
    configure()
    const { bodies, restore } = captureFetchBodies()

    await captureMcpAnalyticsServerEvent({
      event: AnalyticsEvents.SLACK_ALERT_POSTED,
      properties: { slack_rule_type: 'job_failed' },
      includeAnonymous: false,
      identifiedDistinctId: 'hashed-org-key',
      identifiedOrganizationGroup: 'org-1',
      identifiedPersonProfile: false,
    })

    restore()

    const [capture] = (bodies[0] as { batch: Array<{ properties: Record<string, unknown> }> }).batch
    expect(capture?.properties).toMatchObject({
      distinct_id: 'hashed-org-key',
      $process_person_profile: false,
      $groups: { organization: 'org-1' },
    })
  })

  it('clamps stale explicit timestamps for MCP analytics capture', async () => {
    resetServerAnalyticsForTests()
    configure({ appPosthogKey: 'phc_durabull' })
    const { bodies, restore } = captureFetchBodies()
    const before = Date.now()

    await captureMcpAnalyticsServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      includeAnonymous: true,
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      identifiedDistinctId: 'hashed-user-1',
      organizationId: 'org-1',
      timestamp: '2000-01-01T00:00:00.000Z',
    })

    restore()
    const after = Date.now()

    const batch = (bodies[0] as { batch: Array<{ timestamp: string }> }).batch
    expect(batch).toHaveLength(2)
    for (const event of batch) {
      const stamped = new Date(event.timestamp).getTime()
      expect(stamped).toBeGreaterThanOrEqual(before)
      expect(stamped).toBeLessThanOrEqual(after)
    }
  })
})

describe('captureAnonymousServerEvent OSS cloud forwarding', () => {
  beforeEach(() => {
    resetServerAnalyticsForTests()
    configure({
      collectEnabled: false,
      collectSigningSecret: 'collect-signing-secret',
      cloudCollectUrl: 'https://app.durabull.io/api/telemetry/collect',
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  it('forwards a signed batch with clamped timestamps', async () => {
    const { calls, restore } = captureFetchCalls()
    const before = Date.now()

    await captureAnonymousServerEvent({
      event: AnalyticsEvents.MCP_TOOL_CALLED,
      properties: { tool_name: 'list_jobs', response_class: 'success' },
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'session-1',
      timestamp: '2000-01-01T00:00:00.000Z',
    })

    restore()
    const after = Date.now()

    expect(calls).toHaveLength(1)
    const call = calls[0]
    expect(call.url).toBe('https://app.durabull.io/api/telemetry/collect')
    expect(call.init?.method).toBe('POST')

    const headers = call.init?.headers as Record<string, string>
    const rawBody = String(call.init?.body ?? '')
    const parsedBody = JSON.parse(rawBody) as {
      events: Array<{ timestamp: string }>
    }
    const forwardedTs = new Date(parsedBody.events[0].timestamp).getTime()
    expect(forwardedTs).toBeGreaterThanOrEqual(before)
    expect(forwardedTs).toBeLessThanOrEqual(after)

    const timestamp = headers[TELEMETRY_COLLECT_TIMESTAMP_HEADER]
    const signature = headers[TELEMETRY_COLLECT_SIGNATURE_HEADER]
    expect(timestamp).toBeTruthy()
    expect(signature).toBeTruthy()
    expect(signature).toBe(
      signTelemetryCollectBody('collect-signing-secret', Number(timestamp), rawBody).signature
    )
  })
})

describe('captureAnonymousServerEvent unsigned forwarding', () => {
  beforeEach(() => {
    resetServerAnalyticsForTests()
    configure({
      collectEnabled: false,
      collectSigningSecret: null,
      cloudCollectUrl: 'https://app.durabull.io/api/telemetry/collect',
      getRuntimeContext: () => ({
        ...baseRuntime,
        deployment: 'self_hosted',
        distribution: 'docker',
      }),
    })
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  it('forwards an unsigned batch with the runtime context when no signing secret is set', async () => {
    const { calls, restore } = captureFetchCalls()

    await captureAnonymousServerEvent({
      event: AnalyticsEvents.INSTANCE_ACTIVE,
      properties: {},
      anonymousInstanceId: 'anon-instance-id',
      sessionId: 'instance-heartbeat',
    })

    restore()

    expect(calls).toHaveLength(1)
    const headers = calls[0].init?.headers as Record<string, string>
    expect(headers[TELEMETRY_COLLECT_SIGNATURE_HEADER]).toBeUndefined()
    expect(headers[TELEMETRY_COLLECT_TIMESTAMP_HEADER]).toBeUndefined()

    const body = JSON.parse(String(calls[0].init?.body ?? '{}')) as {
      runtime: Record<string, unknown>
      events: Array<{ properties: Record<string, unknown> }>
    }
    expect(body.runtime).toMatchObject({
      deployment: 'self_hosted',
      distribution: 'docker',
      release_channel: 'docker',
      api_version: '1.45.0',
    })
    expect(body.events[0].properties).toMatchObject({
      deployment: 'self_hosted',
      distribution: 'docker',
    })
  })
})

describe('captureAnonymousServerEvent rejectOnFailure', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  const heartbeat = {
    event: AnalyticsEvents.INSTANCE_ACTIVE,
    properties: {},
    anonymousInstanceId: 'anon-instance-id',
    sessionId: 'instance-heartbeat',
    rejectOnFailure: true,
  }

  it('throws when the cloud collector rejects a forwarded event', async () => {
    resetServerAnalyticsForTests()
    configure({ collectEnabled: false })
    globalThis.fetch = (async () => new Response(null, { status: 429 })) as unknown as typeof fetch

    await expect(captureAnonymousServerEvent(heartbeat)).rejects.toThrow(
      'Telemetry cloud collector rejected batch'
    )
  })

  it('throws when PostHog rejects a direct Cloud capture', async () => {
    resetServerAnalyticsForTests()
    configure()
    globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch

    await expect(captureAnonymousServerEvent(heartbeat)).rejects.toThrow(
      'Anonymous telemetry upstream rejected batch'
    )
  })

  it('throws when Cloud ingest is not configured', async () => {
    resetServerAnalyticsForTests()
    configure({ durabullTelemetryPosthogKey: null })

    await expect(captureAnonymousServerEvent(heartbeat)).rejects.toThrow(
      'Anonymous telemetry ingest is not configured'
    )
  })

  it('throws when the event fails validation', async () => {
    resetServerAnalyticsForTests()
    configure()

    await expect(
      captureAnonymousServerEvent({ ...heartbeat, properties: { email: 'a@example.com' } })
    ).rejects.toThrow('Anonymous telemetry invalid: invalid_properties')
  })
})

type SentEvent = { event: string; properties: Record<string, unknown> }

describe('events of visitors and new users', () => {
  const originalFetch = globalThis.fetch
  let sent: { url: string; body: { api_key: string; batch: SentEvent[] } }[]
  let status: number

  beforeEach(() => {
    sent = []
    status = 200
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) })
      return new Response(null, { status })
    }) as unknown as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    resetServerAnalyticsForTests()
  })

  const started = {
    event: AnalyticsEvents.DEMO_VISIT_STARTED,
    properties: { surface: 'demo', demo_kind: 'live', $session_id: 'session-1' },
    distinctId: 'anonymous-1',
  }

  it('keeps a visitor anonymous and out of the numbers about customers', async () => {
    configure()
    await captureVisitorServerEvent(started)
    expect(sent).toHaveLength(1)
    // The project of the site and the app, or the visit could not be linked to a signup.
    expect(sent[0]?.body.api_key).toBe('phc_app')
    const { event, properties } = sent[0]?.body.batch[0] ?? {}
    expect(event).toBe('demo_visit_started')
    expect(properties).toMatchObject({
      ...started.properties,
      distinct_id: 'anonymous-1',
      $process_person_profile: false,
    })
    expect(properties).not.toHaveProperty('deployment')
    expect(properties).not.toHaveProperty('$groups')
  })

  it('sends nothing without a project, in development or with an unknown property', async () => {
    configure({ appPosthogKey: null })
    await captureVisitorServerEvent(started)
    configure({ enabled: false })
    await captureVisitorServerEvent(started)
    configure()
    await expect(
      captureVisitorServerEvent({ ...started, properties: { queue_name: 'orders' } })
    ).rejects.toThrow('invalid_properties')
    expect(sent).toHaveLength(0)
  })

  it('reports when PostHog refuses', async () => {
    configure()
    status = 401
    await expect(captureVisitorServerEvent(started)).rejects.toThrow('rejected')
  })

  it('records a signup as the person the browser identifies', async () => {
    configure()
    await captureUserServerEvent({
      event: AnalyticsEvents.USER_CREATED,
      userId: 'user_1',
      properties: { auth_method: 'github' },
    })
    expect(sent[0]?.body.batch).toHaveLength(1)
    expect(sent[0]?.body.batch[0]?.properties).toMatchObject({
      distinct_id: 'user_1',
      auth_method: 'github',
      deployment: 'cloud',
      $process_person_profile: true,
    })
  })
})
