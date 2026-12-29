import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bunFiles } from '../../../apps/web/server/bun-files'
import { createSiteHandler } from '../../../apps/web/server/site'
import { exerciseApi } from './exercise-api'

/**
 * Runs the last image from before the single container and the new one alternately
 * against the same database and Redis, and checks that nothing is lost either way.
 *
 * A small proxy keeps one address for both: it serves the static files with the routing
 * code of the product, and forwards the rest to whichever container is running.
 */

const baseline =
  'ghcr.io/durabullhq/durabull@sha256:b280e203634e8c6eb439101f52ae7c06dcefeeb7e8681b8bc4992d1ec174dd56'
const candidate = process.env.DURABULL_REVIEW_IMAGE || 'durabull-render:review'
const scratch = await mkdtemp(join(tmpdir(), 'durabull-unified-'))
const prefix = `durabull-unified-${crypto.randomUUID().slice(0, 8)}`
const network = `${prefix}-net`,
  postgres = `${prefix}-pg`,
  redis = `${prefix}-redis`,
  backend = `${prefix}-app`
const containers = new Set<string>()
const password = crypto.randomUUID().replaceAll('-', '')
let networkCreated = false
let cleanupPromise: Promise<void> | undefined
async function command(args: string[]) {
  const process = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (code) throw new Error(`${args[0]} ${args[1]} failed: ${err}`)
  return out.trim()
}
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}
async function launch(name: string, args: string[]) {
  await command(['docker', 'create', '--name', name, '--network', network, ...args])
  containers.add(name)
  await command(['docker', 'start', name])
}
async function cleanup() {
  cleanupPromise ??= (async () => {
    const errors: unknown[] = []
    for (const name of [...containers].reverse()) {
      await command(['docker', 'rm', '-fv', name]).catch((error) => errors.push(error))
    }
    if (networkCreated)
      await command(['docker', 'network', 'rm', network]).catch((error) => errors.push(error))
    await rm(scratch, { recursive: true, force: true })
    await rm('/tmp/durabull-unified-fixture.json', { force: true })
    if (errors.length) throw new AggregateError(errors, 'Local fixture cleanup incomplete')
  })()
  return cleanupPromise
}
process.once('SIGTERM', () => {
  void cleanup().then(() => process.exit(0))
})
try {
  const candidateDigest = await command([
    'docker',
    'image',
    'inspect',
    '--format',
    '{{.Id}}',
    candidate,
  ])
  await command(['docker', 'network', 'create', '--subnet', '10.253.236.0/24', network])
  networkCreated = true
  await command([
    'openssl',
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    join(scratch, 'key.pem'),
    '-out',
    join(scratch, 'cert.pem'),
    '-days',
    '1',
    '-subj',
    `/CN=${redis}`,
    '-addext',
    `subjectAltName=DNS:${redis}`,
  ])
  await writeFile(
    join(scratch, 'pg.env'),
    `POSTGRES_PASSWORD=${password}\nPOSTGRES_DB=durabull_proof`,
    { mode: 0o600 }
  )
  await writeFile(
    join(scratch, 'redis.conf'),
    `bind 0.0.0.0\nport 6379\ntls-port 6380\ntls-cert-file /proof/cert.pem\ntls-key-file /proof/key.pem\ntls-ca-cert-file /proof/cert.pem\ntls-auth-clients no\nrequirepass ${password}\nsave ""\nappendonly no\n`,
    { mode: 0o600 }
  )
  await launch(postgres, ['--env-file', join(scratch, 'pg.env'), 'postgres:18-bookworm'])
  await launch(redis, [
    '--user',
    '0',
    '-v',
    `${scratch}:/proof:ro`,
    'redis:8-alpine',
    'redis-server',
    '/proof/redis.conf',
  ])
  for (let n = 0; n < 120; n++) {
    if (
      await command(['docker', 'exec', postgres, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).then(
        () => true,
        () => false
      )
    )
      break
    await Bun.sleep(500)
  }
  let backendOrigin = ''
  const edge = createSiteHandler({
    files: bunFiles(join(import.meta.dir, '../../../apps/web/dist-edge/public')),
    surfaceOf: ({ hostname }) => (hostname === 'localhost' ? 'site' : 'app'),
    backend(request) {
      const url = new URL(request.url)
      return fetch(backendOrigin + url.pathname + url.search, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
        // Pass compressed responses through untouched.
        decompress: false,
      }).catch(() => new Response('No container is running', { status: 503 }))
    },
  })
  const front = Bun.serve({ port: 0, idleTimeout: 255, fetch: edge })
  const port = front.port!
  const origin = `http://127.0.0.1:${port}`,
    marketingOrigin = `http://localhost:${port}`
  const redisUrl = `redis://:${password}@${redis}:6379`,
    tlsRedisUrl = `rediss://:${password}@${redis}:6380`
  const environment = {
    PORT: '3000',
    APP_BASE_URL: origin,
    BETTER_AUTH_URL: origin,
    DATABASE_URL: `postgres://postgres:${password}@${postgres}:5432/durabull_proof`,
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    DURABULL_REDIS_URL_ENCRYPTION_KEY:
      crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', ''),
    DURABULL_BILLING_ENABLED: 'false',
    // Its Redis is a container on the same private network.
    DURABULL_ALLOW_INTERNAL_REDIS: 'true',
    DURABULL_ALERT_POLL_INTERVAL_MS: '1000',
    DURABULL_ALERT_JOB_RESOLVE_INTERVAL_MS: '1000',
    SLACK_CLIENT_ID: 'proof-client',
    SLACK_CLIENT_SECRET: 'proof-secret',
    SLACK_SIGNING_SECRET: 'proof-signing-secret',
  }
  const envFile = join(scratch, 'app.env')
  await writeFile(
    envFile,
    Object.entries(environment)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
    { mode: 0o600 }
  )
  const revisions = [] as { image: string; readyMs: number; stopMs?: number }[]
  async function start(image: string) {
    // The size used in production; the old image needs more to start at all.
    const limits =
      image === candidate
        ? ['--memory', '512m', '--memory-swap', '512m', '--cpus', '0.5']
        : ['--memory', '1g', '--cpus', '1']
    if (image === candidate) image = candidateDigest
    const started = Date.now()
    await launch(backend, [
      '--platform',
      'linux/amd64',
      ...limits,
      '-p',
      '127.0.0.1::3000',
      '--env-file',
      envFile,
      image,
    ])
    backendOrigin = `http://${await command(['docker', 'port', backend, '3000/tcp'])}`
    for (let n = 0; n < 480; n++) {
      if (
        await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) }).then(
          (r) => r.ok,
          () => false
        )
      ) {
        revisions.push({ image, readyMs: Date.now() - started })
        return
      }
      await Bun.sleep(125)
    }
    const logs = await command(['docker', 'logs', '--tail', '35', backend])
    throw new Error('App failed readiness: ' + logs)
  }
  async function stop() {
    const began = Date.now()
    await command(['docker', 'stop', '-t', '30', backend])
    revisions.at(-1)!.stopMs = Date.now() - began
    await command(['docker', 'rm', backend])
    containers.delete(backend)
  }
  await start(baseline)
  await exerciseApi(origin, tlsRedisUrl, 'unused-local-token', {
    allowSelfSignedCerts: true,
    runtimeName: 'older image',
    async beforeSignOut(actor, connectionId) {
      const path = `/api/c/${connectionId}/queues/rollback-proof/jobs`
      const created = await actor(path, { name: 'retained', data: { rollback: true } })
      assert(created.ok, 'Could not create rollback job')
      const { jobId } = (await created.json()) as { jobId: string }
      for (const image of [candidate, baseline, candidate]) {
        await stop()
        await start(image)
        const session = await actor('/api/auth/get-session')
        assert(
          session.ok && ((await session.json()) as { session?: unknown }).session,
          'Session lost across image rollback'
        )
        assert((await actor(`/api/connections/${connectionId}`)).ok, 'Encrypted connection lost')
        const job = await actor(`${path}/${jobId}`)
        assert(
          job.ok && ((await job.json()) as { data: { rollback: boolean } }).data.rollback,
          'Job lost across image rollback'
        )
        assert(
          (await actor('/api/billing/overview')).status !== 500,
          'Billing overview failed after rollback'
        )
        console.log(
          'PASS revision switch preserves session, encrypted Redis connection and job:',
          image
        )
      }
      const columns = await command([
        'docker',
        'exec',
        postgres,
        'psql',
        '-U',
        'postgres',
        '-d',
        'durabull_proof',
        '-Atc',
        "SELECT column_name FROM information_schema.columns WHERE table_name='organization_entitlement' AND column_name='migration_grant_expires_at'",
      ])
      assert(columns === 'migration_grant_expires_at', 'Rollback-required column was dropped')
      const publicPage = await fetch(marketingOrigin + '/')
      assert(
        publicPage.ok && (await publicPage.text()).includes('Agentic operations'),
        'Public home page failed'
      )
      // Verify background alert monitor fires inside the unified container and persists across restart
      const ruleRes = await actor(`/api/c/${connectionId}/alerts/rules`, {
        name: 'Unified Background Proof',
        type: 'redis_health',
        config: { metric: 'used_memory_megabytes', threshold: 0.1 },
        cooldownMinutes: 1,
        enabled: true,
      })
      assert(ruleRes.status === 201, `Could not create alert rule: ${ruleRes.status}`)
      const { rule } = (await ruleRes.json()) as { rule: { id: string } }
      let fired = false
      // Alert monitor includes up to 30s random startup jitter (MAX_STARTUP_JITTER_MS).
      for (let attempt = 0; attempt < 80; attempt++) {
        const eventsRes = await actor(`/api/c/${connectionId}/alerts/events`)
        if (eventsRes.ok) {
          const payload = (await eventsRes.json()) as {
            events?: Array<{ alertRuleId?: string }>
          }
          if (payload.events?.some((e) => e.alertRuleId === rule.id)) {
            fired = true
            break
          }
        }
        await Bun.sleep(500)
      }
      assert(fired, 'Background alert monitor did not fire within 40s')
      // Clean restart recovery check on the unified candidate image
      await stop()
      await start(candidate)
      const postRestartEvents = await actor(`/api/c/${connectionId}/alerts/events`)
      assert(postRestartEvents.ok, 'Alert events unavailable after container restart')
      const postRestartPayload = (await postRestartEvents.json()) as {
        events?: Array<{ alertRuleId?: string }>
      }
      assert(
        postRestartPayload.events?.some((e) => e.alertRuleId === rule.id),
        'Alert event lost after restart'
      )
      console.log('PASS background alert monitoring + clean restart recovery')

      // Verify SEO, LLM, search, editorial images, Storybook /ui/, redirects, and 404 parity
      const robots = await fetch(marketingOrigin + '/robots.txt')
      assert(robots.ok && (await robots.text()).includes('sitemap.xml'), '/robots.txt failed')
      const sitemap = await fetch(marketingOrigin + '/sitemap.xml')
      assert(sitemap.ok && (await sitemap.text()).includes('<urlset'), '/sitemap.xml failed')
      const llms = await fetch(marketingOrigin + '/llms.txt')
      assert(llms.ok && (await llms.text()).includes('# Durabull'), '/llms.txt failed')
      const llmsFull = await fetch(marketingOrigin + '/llms-full.txt')
      assert(llmsFull.ok && (await llmsFull.text()).length > 1000, '/llms-full.txt failed')
      const searchApi = await fetch(marketingOrigin + '/api/search')
      assert(
        searchApi.ok && searchApi.headers.get('content-type')?.includes('application/json'),
        '/api/search failed'
      )
      await searchApi.json()
      const searchJson = await fetch(marketingOrigin + '/search-index.json')
      assert(searchJson.ok, '/search-index.json failed')
      await searchJson.json()
      const mcpHtml = await fetch(marketingOrigin + '/mcp-app.html')
      assert(mcpHtml.ok && (await mcpHtml.text()).includes('<html'), '/mcp-app.html failed')
      const ogPng = await fetch(marketingOrigin + '/images/editorial/compare.png')
      assert(
        ogPng.ok && ogPng.headers.get('content-type')?.includes('image/png'),
        '/images/editorial/compare.png failed'
      )
      const uiRedirect = await fetch(marketingOrigin + '/ui?path=/story/x', { redirect: 'manual' })
      assert(
        uiRedirect.status === 308 && uiRedirect.headers.get('location') === '/ui/?path=/story/x',
        '/ui redirect failed'
      )
      const uiIndex = await fetch(marketingOrigin + '/ui/')
      assert(uiIndex.ok && (await uiIndex.text()).includes('<!DOCTYPE html'), '/ui/ failed')
      const uiMeta = await fetch(marketingOrigin + '/ui/index.json')
      assert(uiMeta.ok, '/ui/index.json failed')
      const mcpPage = await fetch(marketingOrigin + '/mcp?source=proof', { redirect: 'manual' })
      assert(
        mcpPage.status === 200 && mcpPage.headers.get('content-type')?.includes('text/html'),
        'The public /mcp page failed'
      )
      const missingPublic = await fetch(marketingOrigin + '/nonexistent-public-route/')
      assert(missingPublic.status === 404, `Expected 404 on unknown public route, got ${missingPublic.status}`)
      const internalPrefix = await fetch(marketingOrigin + '/~marketing/')
      assert(internalPrefix.status === 404, 'Internal /~marketing/ prefix should return 404')
      const memUsage = await command([
        'docker',
        'stats',
        '--no-stream',
        '--format',
        '{{.MemUsage}}',
        backend,
      ])
      console.log('PASS public artifacts, /ui/, redirects, 404; container memory:', memUsage)
    },
  })
  await exerciseApi(origin, tlsRedisUrl, 'unused-local-token', {
    allowSelfSignedCerts: true,
    runtimeName: 'new image',
  })
  const email = `browser-${crypto.randomUUID()}@example.com`,
    browserPassword = `Proof-${crypto.randomUUID()}!`
  const signup = await fetch(origin + '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ email, password: browserPassword, name: 'Unified Browser Proof' }),
  })
  assert(signup.ok, 'Browser fixture signup failed')
  await writeFile(
    '/tmp/durabull-unified-fixture.json',
    JSON.stringify({
      origin,
      marketingOrigin,
      email,
      password: browserPassword,
      redisUrl: tlsRedisUrl,
      name: backend,
      postgres,
      network,
    }),
    { mode: 0o600 }
  )
  await Bun.write(
    '/tmp/durabull-unified-rollback-results.json',
    JSON.stringify(
      {
        baseline,
        candidate,
        candidateDigest,
        revisions,
        externalStorage: true,
        legacySchemaRetained: true,
      },
      null,
      2
    )
  )
  console.log(
    'PASS full API parity and exact-image A/B/A/B rollback; READY',
    origin,
    marketingOrigin
  )
  if (process.argv.includes('--keep')) await new Promise(() => {})
} finally {
  await cleanup()
}
process.exit(0)
