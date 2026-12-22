/**
 * Brings one release to production: upload it, compare it with what is live, switch to it, wait
 * until it serves, and go back if it does not. `deploy-cloudflare.ts` is the command line for it.
 *
 * Uploading changes nothing for visitors, so everything that can be checked is checked between
 * the upload and the switch. Settings are only ever reported by name, because the log is public.
 */
import {
  CONTAINER_ENV_KEYS,
  isContainerFenced,
  shouldKeepContainerAwake,
} from '../cloudflare/env-allowlist'

interface Binding {
  name: string
  type: string
  text?: string
}

/** What `wrangler versions view --json` prints. */
export interface Version {
  id: string
  resources: { bindings: Binding[] }
}

export interface ReleaseTools {
  /** Runs Wrangler and returns what it printed as JSON. The output is not shown. */
  read<T>(args: string[]): Promise<T>
  /** Uploads a version that stays inactive and returns its id. */
  upload(): Promise<string>
  /** Sends all traffic to a version. */
  activate(version: string, message: string): Promise<void>
  fetch(url: string): Promise<Response>
  sleep(ms: number): Promise<unknown>
  now(): number
  log(message: string): void
}

export interface ReleaseOptions {
  /** `vars` of the environment in wrangler.jsonc: the settings this repository decides. */
  vars: Record<string, string>
  site: string
  app: string
  /** The build the new container has to report. */
  buildId: string
}

const LIVE_TIMEOUT_MS = 15 * 60_000
/** Longer than Cloudflare takes to bring a new version to every location. */
const SPREADING_TIMEOUT_MS = 3 * 60_000

const readByTheContainer = new Set<string>(CONTAINER_ENV_KEYS)
const isSetting = ({ type }: Binding) => type === 'plain_text' || type === 'secret_text'

function plainSettings(version: Version): Record<string, string | undefined> {
  return Object.fromEntries(
    version.resources.bindings
      .filter(({ type }) => type === 'plain_text')
      .map(({ name, text }) => [name, text])
  )
}

/**
 * The background jobs must have exactly one owner. Moving them is a decision about the other
 * owner as well, which a pipeline cannot see, so a release never starts or stops them.
 */
export function jobsProblem(live: Version, settings: Record<string, unknown>): string | null {
  if (isContainerFenced(settings)) return 'This release would keep the app from starting'
  const before = shouldKeepContainerAwake(plainSettings(live))
  const after = shouldKeepContainerAwake(settings)
  if (before === after) return null
  return (
    `The background jobs are ${before ? 'on' : 'off'} in the live version, and this release ` +
    `would turn them ${after ? 'on' : 'off'}. Move them by hand first: see "Background jobs" in README.md`
  )
}

/** Why a version must not replace the live one. Never contains a value. */
export function settingsProblems(
  live: Version,
  next: Version,
  vars: Record<string, string>
): string[] {
  const problems: string[] = []
  const after = new Map(next.resources.bindings.map((binding) => [binding.name, binding]))

  for (const [name, value] of Object.entries(vars)) {
    const binding = after.get(name)
    if (binding?.type !== 'plain_text' || binding.text !== value) {
      problems.push(`${name} is not what wrangler.jsonc says`)
    }
  }
  for (const before of live.resources.bindings) {
    const { name, type, text } = before
    if (name in vars) continue
    const binding = after.get(name)
    if (!binding) {
      if (!isSetting(before) || readByTheContainer.has(name)) problems.push(`${name} is missing`)
    } else if (binding.type !== type) {
      problems.push(`${name} changed from ${type} to ${binding.type}`)
    } else if (type === 'plain_text' && binding.text !== text) {
      problems.push(`${name} differs from the live version`)
    }
  }
  const jobs = jobsProblem(live, plainSettings(next))
  if (jobs) problems.push(jobs)
  return problems
}

async function liveVersion(tools: ReleaseTools): Promise<string> {
  const { versions } = await tools.read<{
    versions: { version_id: string; percentage: number }[]
  }>(['deployments', 'status'])
  const [only, ...others] = versions
  if (!only || others.length > 0 || only.percentage !== 100) {
    throw new Error('More than one version is live. Send all traffic to one of them first')
  }
  return only.version_id
}

const view = (tools: ReleaseTools, version: string) =>
  tools.read<Version>(['versions', 'view', version])

/** The state of a release as visitors get it, or null while its Worker does not answer yet. */
async function rolloutState(tools: ReleaseTools, site: string, version: string) {
  try {
    const response = await tools.fetch(`${site}/__rollout/${version}`)
    return response.ok ? ((await response.json()) as { state: string }).state : null
  } catch {
    return null
  }
}

/**
 * The old container keeps serving until the new one is healthy (see cloudflare/rollout.ts), and
 * a release that never gets there must not count as deployed.
 */
export async function waitUntilLive(tools: ReleaseTools, site: string, version: string) {
  const started = tools.now()
  const elapsed = () => tools.now() - started
  let last: string | undefined
  while (elapsed() < LIVE_TIMEOUT_MS) {
    const state = (await rolloutState(tools, site, version)) ?? 'spreading'
    if (state !== last) tools.log(`[${Math.round(elapsed() / 1000)} s] ${state}`)
    last = state
    if (state === 'live') return
    if (state === 'failed') throw new Error('Its container did not become healthy')
    if (state === 'fenced') throw new Error('Its container is not allowed to start')
    if (state === 'spreading' && elapsed() > SPREADING_TIMEOUT_MS) {
      throw new Error(`${site} does not answer with it`)
    }
    await tools.sleep(1_000)
  }
  throw new Error('It is still not live after 15 minutes')
}

/** One lost request must not take a good release back. */
async function eventually(tools: ReleaseTools, check: () => Promise<string | null>) {
  for (let attempt = 1; ; attempt += 1) {
    const problem = await check().catch((error) => String(error))
    if (!problem) return
    if (attempt === 5) throw new Error(problem)
    await tools.sleep(3_000)
  }
}

async function expectAnswers(tools: ReleaseTools, { site, app, buildId }: ReleaseOptions) {
  for (const url of [`${site}/`, `${app}/`, `${app}/api/health`]) {
    await eventually(tools, async () => {
      const { status } = await tools.fetch(url)
      return status === 200 ? null : `${url} answers ${status}`
    })
  }
  await eventually(tools, async () => {
    const response = await tools.fetch(`${app}/api/app/version`)
    const running = (await response.json()) as { buildId?: string }
    return running.buildId === buildId ? null : 'The container that serves is another build'
  })
}

/** Everything that can be known before a build is worth its time. Returns the live version. */
export async function checkBeforeBuild(
  tools: ReleaseTools,
  { vars, site }: Pick<ReleaseOptions, 'vars' | 'site'>
): Promise<string> {
  const previous = await liveVersion(tools)
  const problem = jobsProblem(await view(tools, previous), vars)
  if (problem) throw new Error(problem)
  // Without this answer the release could not be watched, and would be taken back for nothing.
  const state = await rolloutState(tools, site, previous)
  if (!state) throw new Error(`${site} does not tell this machine the state of the live version`)
  tools.log(`Live now: ${previous} (${state})`)
  return previous
}

export async function release(tools: ReleaseTools, options: ReleaseOptions): Promise<string> {
  const previous = await checkBeforeBuild(tools, options)

  const next = await tools.upload()
  const problems = settingsProblems(
    await view(tools, previous),
    await view(tools, next),
    options.vars
  )
  if (problems.length > 0) {
    throw new Error(`${next} was uploaded but not activated:\n- ${problems.join('\n- ')}`)
  }
  if ((await liveVersion(tools)) !== previous) {
    throw new Error(`${next} was not activated: another version went live in the meantime`)
  }

  tools.log(`Settings match. Switching to ${next}; until it is healthy the previous release serves.`)
  try {
    await tools.activate(next, `Release ${options.buildId.slice(0, 12)}`)
    await waitUntilLive(tools, options.site, next)
    await expectAnswers(tools, options)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    tools.log(`${next} did not work out: ${reason}. Going back to ${previous}.`)
    try {
      await tools.activate(previous, `Back from ${next}`)
      await waitUntilLive(tools, options.site, previous)
    } catch (failure) {
      throw new Error(
        `${reason}. GOING BACK FAILED AS WELL, look at it now. To repeat it by hand: ` +
          `wrangler versions deploy ${previous}@100% --env production`,
        { cause: failure }
      )
    }
    throw new Error(`${reason}. ${previous} is live again.`)
  }
  tools.log(`${next} is live.`)
  return next
}
