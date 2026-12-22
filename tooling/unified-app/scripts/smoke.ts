/**
 * Runs the container image the way its platform does, before it is released. It has to start on an
 * empty database, answer, leave the background jobs to their one owner, and stop in time.
 * Everything happens in a Docker network without a way out, with made-up settings.
 *
 *   bun scripts/smoke.ts [image]            for Cloudflare
 *   bun scripts/smoke.ts --render [image]   for Render, including a second release
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ACTIVATE_PATH, HOLD_BACKGROUND_KEY, READY_PATH } from '../cloudflare/contract'

const POSTGRES = 'postgres:18-bookworm'
const JOBS_STARTED = '[alert-monitor] Starting'
const APP_HOST = 'app.example.com'
/** Render's smallest paid instance, and a quarter of what Cloudflare has. */
const LIMITS = ['--memory', '512m', '--memory-swap', '512m', '--cpus', '0.5']
const START_TIMEOUT_MS = 180_000
const STOP_TIMEOUT_S = 30

async function docker(...args: string[]): Promise<string> {
  const child = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`docker ${args[0]} failed: ${err.trim()}`)
  return `${out}${args[0] === 'logs' ? err : ''}`.trim()
}

interface Lab {
  /** Starts the image under a name that is unique to this run, and returns the container's name. */
  start: (name: string, settings?: Record<string, string>) => Promise<string>
  request: (container: string, path: string, options?: AskOptions) => Promise<Answer>
  /** JSON of a successful answer, or null without a body. */
  ask: (container: string, path: string, method?: string) => Promise<any>
  until: (what: string, timeoutMs: number, check: () => Promise<unknown>) => Promise<void>
  /** Asks the container to stop like the platform would, and fails unless it does so by itself. */
  stop: (container: string) => Promise<number>
}
interface AskOptions {
  method?: string
  port?: number
  headers?: Record<string, string>
}
interface Answer {
  status: number
  headers: Record<string, string>
  body: string
}

function expect(truth: boolean, problem: string): void {
  if (!truth) throw new Error(problem)
}

async function inLab(image: string, run: (lab: Lab) => Promise<void>): Promise<void> {
  const prefix = `durabull-smoke-${randomBytes(4).toString('hex')}`
  const [network, database, client] = ['net', 'db', 'client'].map(
    (part) => `${prefix}-${part}`
  ) as [string, string, string]
  const apps: string[] = []
  const scratch = await mkdtemp(join(tmpdir(), `${prefix}-`))
  const secret = () => randomBytes(32).toString('hex')
  const password = secret()
  const settings = {
    NODE_ENV: 'production',
    APP_BASE_URL: 'https://app.example.com',
    BETTER_AUTH_URL: 'https://app.example.com',
    BETTER_AUTH_SECRET: secret(),
    DATABASE_URL: `postgres://postgres:${password}@${database}:5432/postgres`,
    DURABULL_REDIS_URL_ENCRYPTION_KEY: secret(),
    DURABULL_SECRET_ENCRYPTION_KEY: secret(),
    DURABULL_BILLING_ENABLED: 'false',
  }

  /** The image has neither a shell nor curl, so a second container asks the questions. */
  const request: Lab['request'] = async (app, path, options = {}) => {
    const { method = 'GET', port = 3000, headers = {} } = options
    const script = `const r = await fetch(${JSON.stringify(`http://${app}:${port}${path}`)}, { method: ${JSON.stringify(method)}, headers: ${JSON.stringify(headers)}, redirect: 'manual', decompress: false, signal: AbortSignal.timeout(5000) }); console.log(JSON.stringify({ status: r.status, headers: Object.fromEntries(r.headers), body: await r.text() }))`
    return JSON.parse(await docker('exec', client, 'bun', '-e', script)) as Answer
  }
  const until: Lab['until'] = async (what, timeoutMs, check) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await check().catch(() => false)) return
      if (Date.now() > deadline) throw new Error(`${what} did not happen in ${timeoutMs / 1000} s`)
      await Bun.sleep(500)
    }
  }
  const lines = (values: Record<string, string>) =>
    Object.entries(values)
      .map(([name, value]) => `${name}=${value}`)
      .join('\n')

  try {
    const databaseEnv = join(scratch, 'database.env')
    await writeFile(databaseEnv, lines({ POSTGRES_PASSWORD: password }), { mode: 0o600 })

    const builder = /^FROM \S+ (oven\/bun\S+) AS build$/m.exec(
      await Bun.file(resolve(import.meta.dir, '../Dockerfile')).text()
    )?.[1]
    if (!builder) throw new Error('The Dockerfile no longer names its build image')

    await docker('network', 'create', '--internal', network)
    const launch = (name: string, ...args: string[]) =>
      docker('run', '-d', '--name', name, '--network', network, ...args)
    await launch(database, '--env-file', databaseEnv, POSTGRES)
    await launch(client, '--platform', 'linux/amd64', '--entrypoint', 'sleep', builder, 'infinity')
    await until('Starting PostgreSQL', 60_000, () =>
      docker('exec', database, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres')
    )

    await run({
      request,
      until,
      start: async (name, extra = {}) => {
        const app = `${prefix}-${name}`
        const env = join(scratch, `${name}.env`)
        await writeFile(env, lines({ ...settings, ...extra }), { mode: 0o600 })
        apps.push(app)
        await launch(app, '--platform', 'linux/amd64', ...LIMITS, '--env-file', env, image)
        return app
      },
      ask: async (app, path, method = 'GET') => {
        const { status, body } = await request(app, path, { method })
        if (status >= 300) throw new Error(`${method} ${path} answers ${status}`)
        return body ? JSON.parse(body) : null
      },
      stop: async (app) => {
        const stopping = Date.now()
        await docker('stop', '-t', String(STOP_TIMEOUT_S), app)
        const exitCode = await docker('inspect', '--format', '{{.State.ExitCode}}', app)
        expect(exitCode === '0', `It exits with ${exitCode} when asked to stop`)
        return Date.now() - stopping
      },
    })
  } catch (error) {
    for (const app of apps) {
      console.error(await docker('logs', '--tail', '40', app).catch(() => 'No log'))
    }
    throw error
  } finally {
    await docker('rm', '-fv', ...apps, client, database).catch(() => {})
    await docker('network', 'rm', network).catch(() => {})
    await rm(scratch, { recursive: true, force: true })
  }
}

const memoryOf = (app: string) => docker('stats', '--no-stream', '--format', '{{.MemUsage}}', app)
const logOf = (app: string) => docker('logs', app)

export async function smoke(image: string, expectedBuildId: string): Promise<void> {
  await inLab(image, async ({ start, ask, until, stop }) => {
    const started = Date.now()
    const app = await start('app', { DURABULL_CLOUD: 'true', [HOLD_BACKGROUND_KEY]: 'true' })
    await until('Becoming ready', START_TIMEOUT_MS, () => ask(app, READY_PATH))
    const readyMs = Date.now() - started

    expect((await ask(app, '/api/health')).status === 'ok', 'The health check is not ok')
    const { buildId } = await ask(app, '/api/app/version')
    expect(buildId === expectedBuildId, `It is build ${buildId}, not ${expectedBuildId}`)
    expect((await ask(app, READY_PATH)).held === true, 'It does not wait for the background jobs')
    expect(!(await logOf(app)).includes(JOBS_STARTED), 'The jobs started on their own')

    await ask(app, ACTIVATE_PATH, 'POST')
    expect((await ask(app, READY_PATH)).held === false, 'It did not take over the background jobs')
    await until('Starting the background jobs', 30_000, async () =>
      (await logOf(app)).includes(JOBS_STARTED)
    )
    const memory = await memoryOf(app)
    const stopMs = await stop(app)
    console.log(
      `Image works: ready in ${readyMs} ms, ${memory} in use, stopped in ${stopMs} ms, build ${expectedBuildId}`
    )
  })
}

/** One container is the whole product, and a deploy runs the next one beside it for a while. */
export async function smokeRender(image: string, expectedBuildId: string): Promise<void> {
  await inLab(image, async ({ start, request, until, stop }) => {
    // Render picks the port and calls the service by its public hostnames.
    const port = 10_000
    const visit = (app: string, host: string, path: string, headers = {}) =>
      request(app, path, { port, headers: { host, 'x-forwarded-proto': 'https', ...headers } })
    const launch = async (name: string) => {
      const started = Date.now()
      const app = await start(name, { PORT: String(port) })
      await until(`Becoming healthy (${name})`, START_TIMEOUT_MS, async () => {
        const { status } = await visit(app, 'durabull.io', '/api/health')
        return status === 200
      })
      return { app, readyMs: Date.now() - started }
    }

    const first = await launch('first')
    const version = JSON.parse((await visit(first.app, APP_HOST, '/api/app/version')).body)
    expect(
      version.buildId === expectedBuildId,
      `It is build ${version.buildId}, not ${expectedBuildId}`
    )
    const pages: string[] = []
    for (const host of ['durabull.io', APP_HOST]) {
      const page = await visit(first.app, host, '/')
      expect(
        page.status === 200 && page.headers['content-type']?.startsWith('text/html') === true,
        `${host}/ answers ${page.status}`
      )
      pages.push(page.body)
      const packed = await visit(first.app, host, '/', { 'accept-encoding': 'br' })
      expect(packed.headers['content-encoding'] === 'br', `${host}/ is not compressed`)
    }
    expect(pages[0] !== pages[1], 'The public site and the dashboard are the same page')
    const internal = await visit(first.app, APP_HOST, ACTIVATE_PATH, {})
    expect(internal.status !== 200 || !internal.body.includes('"held"'), 'Internal routes are public')
    const left = async (address: string) => {
      const answer = await visit(first.app, APP_HOST, '/api/app/version', {
        'cf-connecting-ip': address,
      })
      return Number(answer.headers['x-ratelimit-remaining'])
    }
    const [one, other] = [await left('192.0.2.1'), await left('192.0.2.2')]
    expect(one > 0 && one === other, `Visitors share one rate limit: ${one}, then ${other} left`)

    await until('Starting the background jobs', 30_000, async () =>
      (await logOf(first.app)).includes(JOBS_STARTED)
    )
    const processes = (await docker('top', first.app, '-eo', 'pid,comm')).split('\n').slice(1)
    expect(processes.length === 1, `It runs ${processes.length} processes: ${processes.join()}`)

    const second = await launch('second')
    await Bun.sleep(10_000)
    expect(!(await logOf(second.app)).includes(JOBS_STARTED), 'Two releases run the jobs at once')
    const memory = await memoryOf(first.app)
    const stopMs = await stop(first.app)
    await until('Taking over the background jobs', 30_000, async () =>
      (await logOf(second.app)).includes(JOBS_STARTED)
    )
    await stop(second.app)
    console.log(
      `Image works: healthy in ${first.readyMs} and ${second.readyMs} ms, ${memory} in use, stopped in ${stopMs} ms, build ${expectedBuildId}`
    )
  })
}

/** The build that `scripts/build.ts` prepared last. */
export async function stagedBuildId(): Promise<string> {
  const file = '../.build/full/tooling/unified-app/server/build-info.json'
  return (await Bun.file(resolve(import.meta.dir, file)).json()).DURABULL_BUILD_ID
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const image = args.find((argument) => !argument.startsWith('--'))
  const buildId = await stagedBuildId()
  if (args.includes('--render')) await smokeRender(image ?? 'durabull-render:review', buildId)
  else await smoke(image ?? 'durabull-unified:review', buildId)
}
