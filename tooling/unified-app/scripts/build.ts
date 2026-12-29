/**
 * Build the image that Render runs, from what this puts into .build first:
 *
 *   .build/edge        static files (site, dashboard, assets)
 *   .build/json, full  pruned workspace the executable is compiled from
 *   .build/migrations  SQL that the previous release can live with
 *
 * Flags: --reuse-web  keep apps/web/dist-edge from an earlier run
 *        --stage-only stop before `docker build`
 */
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dir, '../../..')
const unifiedDir = resolve(root, 'tooling/unified-app')
const staging = resolve(unifiedDir, '.build')
const web = resolve(root, 'apps/web')

async function run(args: string[], cwd = root, extraEnv?: Record<string, string>) {
  const child = Bun.spawn(args, {
    cwd,
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, ...extraEnv },
  })
  if (await child.exited) throw new Error(`Failed: ${args.join(' ')}`)
}

async function gitSha(): Promise<string | undefined> {
  const child = Bun.spawn(['git', 'rev-parse', 'HEAD'], { cwd: root, stderr: 'ignore' })
  const output = (await new Response(child.stdout).text()).trim()
  return (await child.exited) === 0 && output ? output : undefined
}

const { version = '0.0.0' } = JSON.parse(
  await readFile(resolve(root, 'package.json'), 'utf8')
) as { version?: string }

/** Shared by the browser bundles and the container so update checks compare equal. */
const buildMetadata = {
  DURABULL_APP_VERSION: process.env.DURABULL_APP_VERSION?.trim() || version,
  DURABULL_BUILD_ID:
    process.env.DURABULL_BUILD_ID?.trim() ||
    process.env.GITHUB_SHA?.trim() ||
    (await gitSha()) ||
    version,
  DURABULL_BUILD_TIME: process.env.DURABULL_BUILD_TIME?.trim() || new Date().toISOString(),
  DURABULL_RELEASE_CHANNEL: process.env.DURABULL_RELEASE_CHANNEL?.trim() || 'stable',
}

const buildInfoFile = resolve(web, 'dist-edge/build-info.json')
if (process.argv.includes('--reuse-web')) {
  Object.assign(buildMetadata, JSON.parse(await readFile(buildInfoFile, 'utf8')))
} else {
  await run(['bun', 'run', 'build:edge'], web, buildMetadata)
  await Bun.write(buildInfoFile, JSON.stringify(buildMetadata, null, 2))
}

await rm(staging, { recursive: true, force: true })
await run(['bunx', 'turbo', 'prune', '@durabull/unified-app', '--docker', '--out-dir', staging])
// Turbo prunes the lockfile textually; let Bun settle it so --frozen-lockfile holds in Docker.
await run(['bun', 'install', '--lockfile-only', '--ignore-scripts'], resolve(staging, 'json'))

await cp(resolve(web, 'dist-edge/public'), resolve(staging, 'edge'), { recursive: true })
// Not a dependency of the container, whose packages would otherwise include the whole website's.
await cp(resolve(web, 'server'), resolve(staging, 'full/apps/web/server'), { recursive: true })
// Compiled into the executable, so the running container always knows its own build.
await Bun.write(
  resolve(staging, 'full/tooling/unified-app/server/build-info.json'),
  JSON.stringify(buildMetadata, null, 2)
)

// A rollback runs the previous release against this database. Ship only migrations it can live
// with; never edit historical SQL or mark a deferred migration as applied. The ceiling goes by date,
// so new ones must stay below the deferred one, and shipping one means reviewing it and raising the
// ceiling. Those dated after 20261118120000 may be merged in any order among themselves:
// packages/dal/src/db/late-migrations.ts applies what Drizzle skips.
const ceiling = '20261123120000_connection_outage'
const reviewedAndDeferred = new Set(['20261124120000_remove_beta_transition'])
const migrations = resolve(root, 'packages/dal/src/db/migrations')
const compatible = resolve(staging, 'migrations')
await mkdir(compatible, { recursive: true })
const deferred: string[] = []
for (const entry of await readdir(migrations, { withFileTypes: true })) {
  if (entry.isDirectory() && /^\d/.test(entry.name) && entry.name > ceiling) {
    if (!reviewedAndDeferred.has(entry.name)) {
      throw new Error(`Review rollback compatibility before shipping migration ${entry.name}`)
    }
    deferred.push(entry.name)
    continue
  }
  await cp(resolve(migrations, entry.name), resolve(compatible, entry.name), { recursive: true })
}
console.log(`Migrations up to ${ceiling}; deferred: ${deferred.join(', ') || 'none'}`)

if (!process.argv.includes('--stage-only')) {
  await run([
    ...['docker', 'build', '--platform', 'linux/amd64'],
    ...['--target', 'render', '-t', 'durabull-render:review', unifiedDir],
  ])
}
