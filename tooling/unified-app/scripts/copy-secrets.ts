/**
 * Copy settings from a .env file, such as the one Render's dashboard downloads, to
 * Cloudflare. Prints names, never values, and stores nothing.
 *
 *   node scripts/copy-secrets.ts <file>                    test deployment
 *   node scripts/copy-secrets.ts <file> --env production   production
 *
 * Add --dry-run to only see what would be copied. Runs on plain Node.js, so that it
 * works before the repository's Bun version is installed.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { parseArgs, parseEnv } from 'node:util'
import { unstable_readConfig } from 'wrangler'
import { databaseUrlProblems, secretsToCopy } from '../cloudflare/env-allowlist.ts'

const unifiedDir = resolve(import.meta.dirname, '..')
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: { env: { type: 'string', default: '' }, 'dry-run': { type: 'boolean', default: false } },
})
const file = positionals[0]
if (!file || !['', 'production'].includes(flags.env)) {
  console.error('Usage: node scripts/copy-secrets.ts <file.env> [--env production] [--dry-run]')
  process.exit(2)
}

// This repository is public: a file with secrets must never be where it could be committed.
if (realpathSync(file).startsWith(realpathSync(resolve(unifiedDir, '../..')) + sep)) {
  console.error('Move this file out of the repository first, for example to your Downloads folder.')
  process.exit(1)
}

const config = unstable_readConfig({ config: resolve(unifiedDir, 'wrangler.jsonc'), env: flags.env })
const target = flags.env === 'production' ? 'production' : 'test'
const text = readFileSync(file, 'utf8')
const source = parseEnv(text) as Record<string, string>

// An unquoted "#" starts a comment in .env files, but may be part of a password.
for (const line of text.split(/\r?\n/)) {
  const [, key, raw] = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*([^\s"'`].*)$/.exec(line) ?? []
  if (key && raw?.includes('#')) source[key] = raw.trim()
}

const { secrets, missing, ignored } = secretsToCopy(source, target, config.vars)
const names = Object.keys(secrets).sort()
console.log(`${names.length} settings for ${config.name} (${target}):`)
for (const name of names) console.log(`  ${name}`)
if (ignored.length > 0) console.log(`Not copied: ${ignored.sort().join(', ')}`)

const problems = missing.map((name) => `${name} is missing in the file`)
for (const name of ['DATABASE_URL', 'DATABASE_MIGRATION_URL']) {
  const value = secrets[name]
  if (value) problems.push(...databaseUrlProblems(value).map((problem) => `${name} ${problem}`))
}
if (problems.length > 0) {
  console.error(`\nNothing was copied:\n${problems.map((problem) => `  ${problem}`).join('\n')}`)
  process.exit(1)
}
if (flags['dry-run']) process.exit(0)

function wrangler(args: string[], options: { input?: string; capture?: boolean } = {}): string {
  const { status, stdout } = spawnSync(
    resolve(unifiedDir, 'node_modules/.bin/wrangler'),
    [...args, `--env=${flags.env}`],
    {
      cwd: unifiedDir,
      input: options.input,
      encoding: 'utf8',
      stdio: ['pipe', options.capture ? 'pipe' : 'inherit', 'inherit'],
    }
  )
  if (status !== 0) {
    console.error(`\nwrangler ${args.slice(0, 2).join(' ')} failed`)
    process.exit(status ?? 1)
  }
  return stdout ?? ''
}

wrangler(['secret', 'bulk'], { input: JSON.stringify(secrets) })

// Secrets alone reach a busy container only after five minutes. Deploying the version
// they created once more, with this mode, applies them now.
const deployed = JSON.parse(wrangler(['deployments', 'status', '--json'], { capture: true })) as {
  versions: { version_id: string; percentage: number }[]
}
const current = deployed.versions.find((version) => version.percentage === 100)
if (current) {
  wrangler(
    [
      'versions',
      'deploy',
      `${current.version_id}@100%`,
      '--durable-objects-code-update-mode',
      'immediate',
      '--message',
      'Apply changed secrets',
      '--yes',
    ],
    { capture: true }
  )
}
console.log(`\nDone. Now delete the file with the secrets: ${resolve(file)}`)
