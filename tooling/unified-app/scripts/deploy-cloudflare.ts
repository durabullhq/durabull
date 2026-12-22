/**
 * Build everything and deploy it with one command:
 *
 *   bun run deploy:cloudflare -- --env production   production, see scripts/release.ts
 *   bun run deploy:cloudflare                       test deployment (workers.dev)
 *
 * Flags: --dry-run     build, test the image and validate, but change nothing at Cloudflare
 *        --skip-stage  deploy what the previous run prepared in .build
 *        --reuse-web   keep apps/web/dist-edge from an earlier build
 *        --no-wait     do not wait until a test deployment serves
 * Anything else is passed on to Wrangler.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { publicBuild, resolveDeployPublicEnv, wranglerEnvironment } from '../cloudflare/env-allowlist'
import config from '../wrangler.jsonc'
import { checkBeforeBuild, type ReleaseTools, release, waitUntilLive } from './release'
import { smoke, stagedBuildId } from './smoke'

const unifiedDir = resolve(import.meta.dir, '..')
// Only this package has Wrangler. At the root of the repository there is none to find.
const wrangler = resolve(unifiedDir, 'node_modules/.bin/wrangler')
const OWN_FLAGS = new Set(['--skip-stage', '--reuse-web', '--no-wait'])
const args = process.argv.slice(2)
const passthrough = args.filter((arg) => !OWN_FLAGS.has(arg))
const skipStage = args.includes('--skip-stage')
const reuseWeb = args.includes('--reuse-web')
const dryRun = args.includes('--dry-run')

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

/** Uploads everything and returns the id of the new version, or null after a dry run. */
async function upload(command: string[]): Promise<string | null> {
  const directory = await mkdtemp(join(tmpdir(), 'durabull-deploy-'))
  const output = join(directory, 'wrangler.ndjson')
  try {
    await run([wrangler, ...command], { WRANGLER_OUTPUT_FILE_PATH: output })
    if (dryRun) return null
    const entries = (await Bun.file(output).text())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; version_id?: string })
    return entries.find(({ version_id }) => version_id)?.version_id ?? null
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const tools: ReleaseTools = {
  async read<T>(command: string[]) {
    const child = Bun.spawn([wrangler, ...command, '--env', 'production', '--json'], {
      cwd: unifiedDir,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [text, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    // The answer contains settings. Only Cloudflare's own error message may reach the log.
    if (code !== 0) throw new Error(`wrangler ${command[0]} ${command[1]} failed: ${errors.trim()}`)
    return JSON.parse(text.slice(text.indexOf('{'))) as T
  },
  async upload() {
    const buildId = (await stagedBuildId()).slice(0, 12)
    const labels = ['--tag', buildId, '--message', `Release ${buildId}`]
    const version = await upload(['versions', 'upload', ...labels, ...passthrough])
    if (!version) throw new Error('Wrangler did not name the version it uploaded')
    return version
  },
  activate: (version, message) =>
    run([
      wrangler,
      ...['versions', 'deploy', `${version}@100%`, '--env', 'production', '--yes'],
      ...['--message', message],
    ]),
  fetch: (url) => fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'manual' }),
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
  log: (message) => console.log(message),
}

// Kept out of the public repository: the test deployment uses the production database.
const testUrl = process.env.DURABULL_TEST_URL?.trim()
const { target, env } = resolveDeployPublicEnv(passthrough, {
  ...config.vars,
  ...(testUrl ? { APP_BASE_URL: testUrl } : {}),
})
console.log(`Deploying ${target}: ${env.NEXT_PUBLIC_WEB_APP_URL}`)
const productionOptions = {
  vars: config.env.production.vars,
  site: env.NEXT_PUBLIC_SITE_URL ?? '',
  app: env.NEXT_PUBLIC_WEB_APP_URL ?? '',
}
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
      if (!dryRun) throw new Error(message)
      console.warn(message)
    }
  }
  if (target === 'production' && !dryRun) await checkBeforeBuild(tools, productionOptions)
  await run(
    [
      'bun',
      'scripts/build.ts',
      ...(target === 'production' ? [] : ['--stage-only']),
      ...(reuseWeb ? ['--reuse-web'] : []),
    ],
    env
  )
  // Wrangler builds the image once more below. Docker answers that from its cache.
  if (target === 'production') await smoke('durabull-unified:review', await stagedBuildId())
}

if (target === 'production') {
  if (dryRun) await upload(['versions', 'upload', ...passthrough])
  else await release(tools, { ...productionOptions, buildId: await stagedBuildId() })
} else {
  const command = ['deploy', ...(wranglerEnvironment(passthrough) ? [] : ['--env='])]
  const version = await upload([...command, ...passthrough])
  if (version && !args.includes('--no-wait') && testUrl) {
    console.log(`Waiting for ${version} to serve; until then the previous release does.`)
    await waitUntilLive(tools, env.NEXT_PUBLIC_WEB_APP_URL ?? '', version)
  }
}
