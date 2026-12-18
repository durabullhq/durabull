import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '../../..')
const unifiedDir = resolve(root, 'tooling/unified-app')
const staging = resolve(unifiedDir, '.build')

async function run(args: string[], cwd = root) {
  const child = Bun.spawn(args, { cwd, stdout: 'inherit', stderr: 'inherit' })
  if (await child.exited) throw new Error(`Failed: ${args.join(' ')}`)
}

// Build both artifacts: existing Render/Electron SPA and the unified Start public+dashboard app.
if (!process.argv.includes('--reuse-verified-ui')) {
  await run(['bun', 'run', 'build'], resolve(root, 'apps/web'))
  await run(['bun', 'run', 'build:start'], resolve(root, 'apps/web'))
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
