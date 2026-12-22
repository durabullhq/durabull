/**
 * Build everything and deploy it with one command:
 *
 *   bun run deploy:cloudflare                       test deployment (workers.dev)
 *   bun run deploy:cloudflare -- --env production   the real thing
 *
 * Flags: --dry-run     validate and build, but change nothing at Cloudflare
 *        --skip-stage  deploy what the previous run prepared in .build
 *        --reuse-web   keep apps/web/dist-edge from an earlier build
 * Anything else is passed on to `wrangler deploy`.
 */
import { resolve } from 'node:path'
import { resolveDeployPublicEnv, wranglerEnvironment } from '../cloudflare/env-allowlist'
import config from '../wrangler.jsonc'

const unifiedDir = resolve(import.meta.dir, '..')
const OWN_FLAGS = new Set(['--skip-stage', '--reuse-web'])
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
  else console.warn('Sign-in will not work yet: set DURABULL_TEST_URL to the address printed below.')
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

await run([
  resolve(unifiedDir, 'node_modules/.bin/wrangler'),
  'deploy',
  ...(wranglerEnvironment(passthrough) ? [] : ['--env=']),
  ...passthrough,
])
