import { resolve } from 'node:path'
import { resolveDeployPublicEnv } from '../cloudflare/env-allowlist'

const unifiedDir = resolve(import.meta.dir, '..')
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const reuseUi = args.includes('--reuse-verified-ui')
const skipStage = args.includes('--skip-stage')

const passthrough = args.filter(
  (arg) => arg !== '--dry-run' && arg !== '--reuse-verified-ui' && arg !== '--skip-stage'
)

async function run(command: string[], cwd = unifiedDir, extraEnv?: Record<string, string>) {
  const child = Bun.spawn(command, {
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  })
  const code = await child.exited
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${command.join(' ')}`)
  }
}

const deployPublic = resolveDeployPublicEnv(passthrough, process.env)
console.log(
  `[deploy:cloudflare] target=${deployPublic.target} SITE_URL=${deployPublic.env.NEXT_PUBLIC_SITE_URL} WEB_APP_URL=${deployPublic.env.NEXT_PUBLIC_WEB_APP_URL}`
)
if (deployPublic.target === 'production' && !skipStage && !reuseUi) {
  const hasPosthog = Boolean(
    process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim() || process.env.POSTHOG_KEY?.trim()
  )
  const hasGa = Boolean(
    process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim() || process.env.GA_MEASUREMENT_ID?.trim()
  )
  if (!hasPosthog || !hasGa) {
    console.warn(
      `[deploy:cloudflare] Warning: production marketing analytics keys incomplete (posthog=${hasPosthog}, ga=${hasGa}). Set NEXT_PUBLIC_POSTHOG_KEY and NEXT_PUBLIC_GA_MEASUREMENT_ID before live production deploy.`
    )
  }
}

if (!skipStage) {
  const buildArgs = ['bun', 'scripts/build.ts', '--stage-only']
  if (reuseUi) buildArgs.push('--reuse-verified-ui')
  await run(buildArgs, unifiedDir, deployPublic.env)
}

const wranglerBin = resolve(unifiedDir, 'node_modules/.bin/wrangler')
const hasEnvFlag = passthrough.some(
  (arg) => arg === '-e' || arg === '--env' || arg.startsWith('--env=')
)
const wranglerArgs = [
  wranglerBin,
  'deploy',
  '--config',
  'wrangler.jsonc',
  ...(hasEnvFlag ? [] : ['--env=']),
  ...passthrough,
]
if (dryRun) {
  wranglerArgs.push('--dry-run')
}

await run(wranglerArgs)
