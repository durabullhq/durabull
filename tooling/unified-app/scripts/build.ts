import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '../../..')
const unifiedDir = resolve(root, 'tooling/unified-app')
const staging = resolve(unifiedDir, '.build')

async function run(args: string[], cwd = root, extraEnv?: Record<string, string>) {
  const child = Bun.spawn(args, {
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
  })
  if (await child.exited) throw new Error(`Failed: ${args.join(' ')}`)
}

async function resolveGitSha(): Promise<string | undefined> {
  const child = Bun.spawn(['git', 'rev-parse', 'HEAD'], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const output = (await new Response(child.stdout).text()).trim()
  return (await child.exited) === 0 && output.length > 0 ? output : undefined
}

const rootPackage = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as {
  version?: string
}
const buildMetadata = {
  DURABULL_APP_VERSION:
    process.env.DURABULL_APP_VERSION?.trim() || rootPackage.version || '0.0.0',
  DURABULL_BUILD_ID:
    process.env.DURABULL_BUILD_ID?.trim() ||
    process.env.GITHUB_SHA?.trim() ||
    (await resolveGitSha()) ||
    rootPackage.version ||
    '0.0.0',
  DURABULL_BUILD_TIME: process.env.DURABULL_BUILD_TIME?.trim() || new Date().toISOString(),
  DURABULL_RELEASE_CHANNEL: process.env.DURABULL_RELEASE_CHANNEL?.trim() || 'stable',
}

// Build both artifacts: existing Render/Electron SPA and the unified Start public+dashboard app.
if (!process.argv.includes('--reuse-verified-ui')) {
  await run(['bun', 'run', 'build'], resolve(root, 'apps/web'), buildMetadata)
  await run(['bun', 'run', 'build:start'], resolve(root, 'apps/web'), buildMetadata)
}

await rm(staging, { recursive: true, force: true })
await run([
  'bunx',
  'turbo',
  'prune',
  '@durabull/api',
  '@durabull/web',
  '--docker',
  '--out-dir',
  staging,
])
await run(['bun', 'install', '--lockfile-only', '--ignore-scripts'], resolve(staging, 'json'))
await mkdir(resolve(staging, 'artifacts/web'), { recursive: true })
for (const artifact of ['dist', 'dist-start']) {
  await cp(resolve(root, 'apps/web', artifact), resolve(staging, 'artifacts/web', artifact), {
    recursive: true,
  })
}
await Bun.write(
  resolve(staging, 'artifacts/web/dist-start/build-info.json'),
  JSON.stringify(buildMetadata, null, 2)
)

// Keep Render's schema intact until its rollback window is explicitly retired.
// Do not edit historical SQL or mark the deferred destructive migration as applied.
const ceiling = '20261112140000_slack_install_time_and_refresh_generation'
const migrations = resolve(root, 'packages/dal/src/db/migrations')
const compatible = resolve(staging, 'artifacts/migrations')
await mkdir(compatible, { recursive: true })
const deferred: string[] = []
for (const entry of await readdir(migrations, { withFileTypes: true })) {
  if (entry.isDirectory() && /^\d/.test(entry.name) && entry.name > ceiling) {
    if (entry.name !== '20261124120000_remove_beta_transition') {
      throw new Error(`Review rollback compatibility before packaging new migration: ${entry.name}`)
    }
    deferred.push(entry.name)
    continue
  }
  await cp(resolve(migrations, entry.name), resolve(compatible, entry.name), { recursive: true })
}
await Bun.write(
  resolve(staging, 'migration-policy.json'),
  JSON.stringify({ ceiling, deferred }, null, 2)
)
console.log('Rollback-compatible migration ceiling:', ceiling, '; deferred:', deferred.join(', '))

if (!process.argv.includes('--stage-only')) {
  await run(
    [
      'docker',
      'build',
      '--platform',
      'linux/amd64',
      '-f',
      resolve(unifiedDir, 'Dockerfile'),
      '-t',
      'durabull-unified:review',
      unifiedDir,
    ],
    root
  )
}
