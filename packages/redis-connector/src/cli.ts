#!/usr/bin/env node
import { ConfigError, loadConfig } from './config'
import { CONNECTOR_VERSION, Connector } from './connector'
import { createLogger } from './log'
import { openRedis, RedisOpenError } from './redis-target'

const USAGE = `Durabull Redis connector ${CONNECTOR_VERSION}

Connects a Redis server in a private network to Durabull. Opens outbound connections only.

Environment:
  DURABULL_CONNECTOR_TOKEN   Token from Settings → Connections (required)
  REDIS_URL                  redis:// or rediss:// address of your Redis (required)
  DURABULL_URL               Your Durabull address. Default: https://app.durabull.io
  REDIS_TLS_CA               PEM certificate of a private certificate authority
  REDIS_TLS_INSECURE         true accepts any certificate of Redis
  HTTPS_PROXY, NO_PROXY      HTTP proxy for the connection to Durabull
  DURABULL_CONNECTOR_ALLOW_INSECURE
                             true allows http:// for DURABULL_URL on a network you trust
  DURABULL_CONNECTOR_DEBUG   true logs more

Add _FILE to the first two or to REDIS_TLS_CA to read the value from a file.

Options:
  --check     Test the connection to Redis and exit
  --version   Print the version and exit
`

async function main(): Promise<void> {
  const [option] = process.argv.slice(2)
  if (option === '--help' || option === '-h') {
    process.stdout.write(USAGE)
    return
  }
  if (option === '--version' || option === '-v') {
    process.stdout.write(`${CONNECTOR_VERSION}\n`)
    return
  }
  if (option && option !== '--check') throw new ConfigError(`Unknown option.\n\n${USAGE}`)

  const config = loadConfig(process.env)
  const log = createLogger(config.debug)
  log.info(`Durabull Redis connector ${CONNECTOR_VERSION}`)

  // Before anything that takes time: as process 1 of a container it would not even notice a signal.
  let connector: Connector | null = null
  let stopping = false
  const stop = (signal: string) => {
    if (stopping) process.exit(1)
    stopping = true
    log.info(`${signal} received, closing.`)
    // A check that was not finished is no success.
    if (!connector) process.exit(option === '--check' ? 1 : 0)
    connector.stop()
    setTimeout(() => process.exit(0), 1_500).unref()
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))

  try {
    const socket = await openRedis(config.redis)
    socket.destroy()
    log.info('Redis is reachable and accepted the login.')
  } catch (error) {
    const message = error instanceof RedisOpenError ? error.message : 'unknown error'
    log.error(`Cannot use Redis: ${message}. Check REDIS_URL.`)
    if (option === '--check') process.exitCode = 1
    else log.warn('Connecting to Durabull anyway. Redis is tried again on every request.')
  }
  if (option === '--check') return

  connector = new Connector(config, log)
  connector.start()
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof ConfigError ? error.message : 'Unexpected error. Run with --help.'}\n`
  )
  process.exit(1)
})
