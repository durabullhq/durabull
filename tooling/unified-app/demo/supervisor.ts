import { connect } from 'node:net'

const SEED_INTERVAL_MS = 12 * 60 * 60 * 1000
const RESTART_MIN_MS = 1_000
const RESTART_MAX_MS = 5 * 60_000
/** A child that survived this long is considered healthy again and restarts quickly. */
const HEALTHY_AFTER_MS = 60_000
const STOP_GRACE_MS = 1_500
const MIN_PASSWORD_LENGTH = 24
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

type Environment = Record<string, string | undefined>

export interface DemoPlan {
  /** Present when the demo Redis runs inside this container. */
  redis: { port: number; password: string; maxMemoryMb: number } | null
  workloadUrl: string
  seedUrl: string | null
  childEnv: Record<string, string>
}

function isEnabled(value: string | undefined): boolean {
  return ['true', '1', 'yes', 'y', 'on'].includes(value?.trim().toLowerCase() ?? '')
}

function parseRedisUrl(name: string, raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    // Never echo the value: it contains a password.
    throw new Error(`${name} is not a valid URL`)
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error(`${name} must be a redis:// or rediss:// URL`)
  }
  return url
}

/**
 * Decide how to run the public demo from configuration. A loopback URL means
 * "run Redis in here"; any other host is used as is.
 *
 * Workspace members can point a connection at any host, including loopback, so
 * a Redis inside this container must never accept unauthenticated clients.
 */
export function planDemo(env: Environment): DemoPlan | null {
  if (!isEnabled(env.DURABULL_DEMO_ENABLED)) return null

  const seedUrl = env.DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING?.trim() || null
  const workloadUrl = env.WORKLOAD_REDIS_URL?.trim() || seedUrl
  if (!workloadUrl) {
    throw new Error(
      'DURABULL_DEMO_ENABLED needs WORKLOAD_REDIS_URL or DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING'
    )
  }

  const local = [
    parseRedisUrl('WORKLOAD_REDIS_URL', workloadUrl),
    ...(seedUrl ? [parseRedisUrl('DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING', seedUrl)] : []),
  ].filter((url) => LOOPBACK_HOSTS.has(url.hostname))

  let redis: DemoPlan['redis'] = null
  const [first] = local
  if (first) {
    if (local.some((url) => url.protocol !== 'redis:')) {
      throw new Error('The demo Redis in this container speaks redis://, not rediss://')
    }
    if (local.some((url) => url.port !== first.port || url.password !== first.password)) {
      throw new Error('Both demo Redis URLs must use the same port and password')
    }
    const password = decodeURIComponent(first.password)
    if (password.length < MIN_PASSWORD_LENGTH || /[\s"'\\]/.test(password)) {
      throw new Error(
        `The demo Redis needs a password of at least ${MIN_PASSWORD_LENGTH} characters without spaces, quotes or backslashes`
      )
    }
    redis = {
      port: first.port ? Number(first.port) : 6379,
      password,
      maxMemoryMb: Number(env.DURABULL_DEMO_REDIS_MAX_MB) || 64,
    }
  }

  // Children get what the demo needs and none of the product's secrets.
  const childEnv: Record<string, string> = {
    NODE_ENV: 'production',
    WORKLOAD_LOG_LEVEL: 'warn',
    WORKLOAD_REDIS_URL: workloadUrl,
  }
  if (seedUrl) childEnv.DURABULL_DEMO_ACCOUNT_REDIS_CONNECTION_STRING = seedUrl
  for (const [key, value] of Object.entries(env)) {
    if (value && (key.startsWith('WORKLOAD_') || key === 'TZ' || key === 'PATH')) {
      childEnv[key] = value
    }
  }

  return { redis, workloadUrl, seedUrl, childEnv }
}

export function redisConfig(redis: NonNullable<DemoPlan['redis']>): string {
  return [
    'bind 127.0.0.1',
    `port ${redis.port}`,
    'protected-mode yes',
    `requirepass "${redis.password}"`,
    // Demo data is regenerated on every start, so nothing is written to disk.
    'save ""',
    'appendonly no',
    `maxmemory ${redis.maxMemoryMb}mb`,
    // BullMQ requires noeviction.
    'maxmemory-policy noeviction',
    'loglevel warning',
    '',
  ].join('\n')
}

/** Command line for running another role of this same program. */
export function selfCommand(role: string): string[] {
  return Bun.isStandaloneExecutable ? [process.execPath, role] : [process.execPath, Bun.main, role]
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port })
      const finish = (result: boolean) => {
        socket.destroy()
        resolve(result)
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    })
    if (open) return true
    await Bun.sleep(50)
  }
  return false
}

export function superviseDemo(plan: DemoPlan): {
  stop: () => Promise<void>
  /** Settles once the first seeding is over, successful or not. */
  seeded: Promise<void>
} {
  const children = new Set<Bun.Subprocess>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let stopping = false

  const later = (delayMs: number, task: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      task()
    }, delayMs)
    timers.add(timer)
  }

  const run = (command: string[], input?: string) => {
    const child = Bun.spawn(command, {
      env: plan.childEnv,
      stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
      stdout: 'inherit',
      stderr: 'inherit',
    })
    children.add(child)
    void child.exited.then(() => children.delete(child))
    return child
  }

  /** Keep a child running, backing off while it keeps failing. */
  const keepRunning = (name: string, start: () => Bun.Subprocess) => {
    let delay = RESTART_MIN_MS
    const attempt = () => {
      if (stopping) return
      const startedAt = Date.now()
      const retry = (reason: string) => {
        if (stopping) return
        if (Date.now() - startedAt > HEALTHY_AFTER_MS) delay = RESTART_MIN_MS
        console.warn(`[demo] ${name} stopped (${reason}); restarting in ${delay} ms`)
        later(delay, attempt)
        delay = Math.min(delay * 2, RESTART_MAX_MS)
      }
      try {
        void start().exited.then((code) => retry(`exit ${code}`))
      } catch (error) {
        retry(error instanceof Error ? error.message : 'could not start')
      }
    }
    attempt()
  }

  const seed = async () => {
    if (!plan.seedUrl || stopping) return
    const code = await run(selfCommand('demo-seed')).exited
    if (code !== 0 && !stopping) console.warn(`[demo] Reseed failed (exit ${code})`)
  }

  const scheduleSeed = () => {
    later(SEED_INTERVAL_MS, () => {
      void seed().finally(scheduleSeed)
    })
  }

  const seeded = (async () => {
    if (plan.redis) {
      const { redis } = plan
      // Configuration goes through stdin so the password never shows up in a process list.
      keepRunning('redis', () => run(['redis-server', '-'], redisConfig(redis)))
      if (!(await waitForPort(redis.port, 15_000))) {
        console.warn('[demo] Redis is not reachable yet; continuing, clients will retry')
      }
    }
    await seed()
    if (stopping) return
    keepRunning('workload', () => run(selfCommand('demo-workload')))
    scheduleSeed()
  })().catch((error) => {
    console.error('[demo] Supervisor failed:', error instanceof Error ? error.message : error)
  })

  return {
    seeded,
    async stop() {
      stopping = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      const running = [...children]
      for (const child of running) child.kill('SIGTERM')
      const exited = Promise.allSettled(running.map((child) => child.exited))
      await Promise.race([exited, Bun.sleep(STOP_GRACE_MS)])
      for (const child of children) child.kill('SIGKILL')
    },
  }
}
