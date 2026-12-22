/**
 * Build everything and deploy it with one command:
 *
 *   bun run deploy:cloudflare                       test deployment (workers.dev)
 *   bun run deploy:cloudflare -- --env production   the real thing
 *
 * Flags: --dry-run     validate and build, but change nothing at Cloudflare
 *        --skip-stage  deploy what the previous run prepared in .build
 *        --reuse-web   keep apps/web/dist-edge from an earlier build
 *        --no-wait     do not wait until the new release serves
 * Anything else is passed on to `wrangler deploy`.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { publicBuild, resolveDeployPublicEnv, wranglerEnvironment } from '../cloudflare/env-allowlist'
import config from '../wrangler.jsonc'

const unifiedDir = resolve(import.meta.dir, '..')
const OWN_FLAGS = new Set(['--skip-stage', '--reuse-web', '--no-wait'])
const args = process.argv.slice(2)
const passthrough = args.filter((arg) => !OWN_FLAGS.has(arg))
const skipStage = args.includes('--skip-stage')
const reuseWeb = args.includes('--reuse-web')

async function run(command: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd: unifiedDir,
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, ...env },
  })
  const code = await child.exited
  if (code !== 0) throw new Error(`Command failed (${code}): ${command.join(' ')}`)
}

// Kept out of the public repository: the test deployment uses the production database.
const testUrl = process.env.DURABULL_TEST_URL?.trim()
const { target, env } = resolveDeployPublicEnv(passthrough, {
  ...config.vars,
  ...(testUrl ? { APP_BASE_URL: testUrl } : {}),
})
console.log(`Deploying ${target}: ${env.NEXT_PUBLIC_WEB_APP_URL}`)
if (target === 'test') {
  if (testUrl) passthrough.push('--var', `APP_BASE_URL:${env.NEXT_PUBLIC_WEB_APP_URL}`)
  else
    console.warn('Sign-in will not work yet: set DURABULL_TEST_URL to the address printed below.')
}

if (skipStage || reuseWeb) {
  const earlier = Bun.file(
    resolve(unifiedDir, skipStage ? '.build' : '../../apps/web/dist-edge', 'built-for.txt')
  )
  const found = (await earlier.exists()) ? await earlier.text() : 'unknown'
  const wanted =
    target === 'production'
      ? `${env.NEXT_PUBLIC_WEB_APP_URL} with analytics`
      : publicBuild(env)
  if (found !== wanted) {
    throw new Error(
      `The earlier build is for ${found}, not ${wanted}. ` +
        `Run this again without ${skipStage ? '--skip-stage' : '--reuse-web'}.`
    )
  }
}

if (!skipStage) {
  if (target === 'production' && !reuseWeb) {
    // Compiled into the public pages; the same names are used on Render's docs service.
    const missing = ['NEXT_PUBLIC_POSTHOG_KEY', 'NEXT_PUBLIC_GA_MEASUREMENT_ID'].filter(
      (name) => !process.env[name]?.trim()
    )
    if (missing.length > 0) {
      const message = `The public site would lose its analytics. Set ${missing.join(' and ')}`
      if (!args.includes('--dry-run')) throw new Error(message)
      console.warn(message)
    }
  }
  await run(['bun', 'scripts/build.ts', '--stage-only', ...(reuseWeb ? ['--reuse-web'] : [])], env)
}

/** Uploads everything and returns the id of the new version, or null after a dry run. */
async function deploy(): Promise<string | null> {
  const directory = await mkdtemp(join(tmpdir(), 'durabull-deploy-'))
  const output = join(directory, 'wrangler.ndjson')
  try {
    await run(
      [
        resolve(unifiedDir, 'node_modules/.bin/wrangler'),
        'deploy',
        ...(wranglerEnvironment(passthrough) ? [] : ['--env=']),
        ...passthrough,
      ],
      { WRANGLER_OUTPUT_FILE_PATH: output }
    )
    if (args.includes('--dry-run')) return null
    const entries = (await Bun.file(output).text())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; version_id?: string })
    return entries.find((entry) => entry.type === 'deploy')?.version_id ?? null
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * Uploading only makes the new version available. The old container keeps serving until the
 * new one is healthy (see cloudflare/rollout.ts), and a release that never gets there must
 * make this command fail.
 */
async function waitUntilLive(origin: string, version: string) {
  const started = Date.now()
  const seconds = () => Math.round((Date.now() - started) / 1000)
  let last = ''
  while (Date.now() - started < 15 * 60_000) {
    const state = await fetch(`${origin}/__rollout/${version}`, {
      signal: AbortSignal.timeout(20_000),
      redirect: 'manual',
    })
      .then(async (response) =>
        response.ok ? ((await response.json()) as { state: string }).state : 'spreading'
      )
      .catch(() => 'unreachable')
    if (state !== last) console.log(`[${seconds()} s] ${state}`)
    last = state
    if (state === 'live' || state === 'fenced') return
    if (state === 'failed') {
      throw new Error('The new release did not become healthy. The previous one keeps serving.')
    }
    if ((state === 'spreading' || state === 'unreachable') && Date.now() - started > 3 * 60_000) {
      throw new Error(
        `${origin} does not answer with the new release. If its DNS record is not proxied by ` +
          'Cloudflare yet, that is expected: the cron trigger starts the release within minutes.'
      )
    }
    await Bun.sleep(1_000)
  }
  throw new Error('The new release is still not live after 15 minutes')
}

const version = await deploy()
if (version && !args.includes('--no-wait') && (target === 'production' || testUrl)) {
  console.log(`Waiting for ${version} to serve; until then the previous release does.`)
  // The public site reaches this Worker before the dashboard's hostname does.
  const origin = target === 'production' ? env.NEXT_PUBLIC_SITE_URL : env.NEXT_PUBLIC_WEB_APP_URL
  await waitUntilLive(origin ?? '', version)
}
