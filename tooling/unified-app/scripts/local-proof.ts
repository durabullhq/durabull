import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exerciseApi } from './exercise-api'

const baseline =
  'ghcr.io/durabullhq/durabull@sha256:b280e203634e8c6eb439101f52ae7c06dcefeeb7e8681b8bc4992d1ec174dd56'
const candidate = process.env.DURABULL_REVIEW_IMAGE || 'durabull-unified:review'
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
      await command(['docker', 'exec', postgres, 'pg_isready', '-U', 'postgres']).then(
        () => true,
        () => false
      )
    )
      break
    await Bun.sleep(500)
  }
  const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = reserve.port!
  await reserve.stop(true)
  await Bun.sleep(100)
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
    if (image === candidate) image = candidateDigest
    const started = Date.now()
    await launch(backend, [
      '--platform',
      'linux/amd64',
      '--memory',
      '2g',
      '--cpus',
      '1',
      '-p',
      `127.0.0.1:${port}:3000`,
      '--env-file',
      envFile,
      image,
    ])
    for (let n = 0; n < 120; n++) {
      if (
        await fetch(origin + '/api/health', { signal: AbortSignal.timeout(1000) }).then(
          (r) => r.ok,
          () => false
        )
      ) {
        revisions.push({ image, readyMs: Date.now() - started })
        return
      }
      await Bun.sleep(500)
    }
    const logs = await command(['docker', 'logs', '--tail', '35', backend])
    throw new Error('App failed readiness: ' + logs)
  }
  async function stop() {
    const began = Date.now()
    await command(['docker', 'stop', '-t', '15', backend])
    revisions.at(-1)!.stopMs = Date.now() - began
    await command(['docker', 'rm', backend])
    containers.delete(backend)
  }
  await start(baseline)
  await exerciseApi(origin, tlsRedisUrl, 'unused-local-token', {
    allowSelfSignedCerts: true,
    runtimeName: 'exact Render baseline',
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
        'Combined image public SSR failed'
      )
    },
  })
  await exerciseApi(origin, tlsRedisUrl, 'unused-local-token', {
    allowSelfSignedCerts: true,
    runtimeName: 'unified Start + native backend in one container',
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
