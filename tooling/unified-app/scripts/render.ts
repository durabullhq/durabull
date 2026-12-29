/**
 * Puts an image that is already in the registry live on Render and waits until it answers.
 *
 *   bun scripts/render.ts <image>@sha256:<digest> <build id>
 *
 * Render keeps the old release running until the new one is healthy, and drops the new one if it
 * never is. So this fails without an outage: the old release then still answers.
 * CLOUD_DEPLOY_HOOK_URL can start deploys and is a secret. It must never be printed.
 */
const REPOSITORY = 'ghcr.io/durabullhq/durabull'
const APP = 'https://app.durabull.io'
const SITE = 'https://durabull.io'
/** Render gives a release 15 minutes to become healthy; before that it has to pull the image. */
const TIMEOUT_MS = 20 * 60_000
const POLL_MS = 5_000
/** Old and new release answer side by side for a moment while the traffic moves. */
const CONFIRMATIONS = 3

export interface ReleaseInput {
  image: string
  buildId: string
  hookUrl: string | undefined
}

export interface ReleaseTools {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  sleep: (ms: number) => Promise<unknown>
  now: () => number
  log: (message: string) => void
}

const tools: ReleaseTools = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => Bun.sleep(ms),
  now: Date.now,
  log: console.log,
}

/** The hook's address with the image added. Render accepts only the repository the service has. */
export function deployUrl({ image, buildId, hookUrl }: ReleaseInput): string {
  if (!new RegExp(`^${REPOSITORY.replaceAll('.', '\\.')}@sha256:[0-9a-f]{64}$`).test(image)) {
    throw new Error(`The image has to be ${REPOSITORY} with a digest, not a tag that can move`)
  }
  if (!/^[0-9a-f]{40}$/.test(buildId)) throw new Error('The build id has to be a full commit hash')
  const url = hookUrl?.trim() ? URL.parse(hookUrl.trim()) : null
  if (url?.protocol !== 'https:' || url.hostname !== 'api.render.com') {
    throw new Error('CLOUD_DEPLOY_HOOK_URL is missing or is not a Render deploy hook')
  }
  url.searchParams.set('imgURL', image)
  return url.href
}

export async function release(input: ReleaseInput, use: ReleaseTools = tools): Promise<void> {
  const url = deployUrl(input)
  /** Only the status: an error's text could contain the address, which is the secret. */
  const status = await use
    .fetch(url, { method: 'POST', signal: AbortSignal.timeout(30_000) })
    .then((response) => response.status)
    .catch(() => null)
  if (status === null) throw new Error('Render did not answer the deploy request')
  if (status >= 300) throw new Error(`Render refused the deploy with status ${status}`)
  use.log(`Render is deploying ${input.image}`)

  const read = (address: string) =>
    use.fetch(address, { cache: 'no-store', signal: AbortSignal.timeout(10_000) }).catch(() => null)
  const liveBuild = async () => {
    const response = await read(`${APP}/api/app/version`)
    const body = response?.ok ? await response.json().catch(() => null) : null
    return (body as { buildId?: unknown } | null)?.buildId ?? null
  }

  const deadline = use.now() + TIMEOUT_MS
  let confirmed = 0
  let seen: unknown = null
  while (confirmed < CONFIRMATIONS) {
    if (use.now() > deadline) {
      throw new Error(
        `Not live after ${TIMEOUT_MS / 60_000} minutes; ${APP} answers with ${seen ? `build ${seen}` : 'no build'}. ` +
          "Render's Events page says why, and the previous release keeps running."
      )
    }
    await use.sleep(POLL_MS)
    seen = await liveBuild()
    confirmed = seen === input.buildId ? confirmed + 1 : 0
  }

  for (const [address, type] of [
    [`${APP}/api/health`, 'application/json'],
    [`${APP}/`, 'text/html'],
    [`${SITE}/`, 'text/html'],
  ] as const) {
    const response = await read(address)
    if (!response?.ok || !response.headers.get('content-type')?.includes(type)) {
      throw new Error(`Build ${input.buildId} is live, but ${address} answers ${response?.status}`)
    }
  }
  use.log(`Live: build ${input.buildId}`)
}

if (import.meta.main) {
  const [image = '', buildId = ''] = process.argv.slice(2)
  await release({ image, buildId, hookUrl: process.env.CLOUD_DEPLOY_HOOK_URL }).catch((error) => {
    console.error(error instanceof Error ? error.message : 'The deploy failed')
    process.exit(1)
  })
}
