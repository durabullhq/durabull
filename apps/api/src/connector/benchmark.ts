/**
 * Measures what connectors cost: `bun src/connector/benchmark.ts` in apps/api, about a minute.
 * The gateway runs in this process, connectors and a scripted Redis in another one, so the memory
 * reported here is the server's alone.
 */
import net from 'node:net'
import { Redis } from 'ioredis'
import { createIoRedisConnector } from './ioredis-connector'
import { fakeRedis, MemoryRepository, runConnector, runGateway, until } from './testing'

const COUNTS = [100, 500]
const PINGS = 2_000
const IDLE_MS = 60_000

const connectionId = (index: number) => `01890a5d-ac96-774b-bcce-${String(index).padStart(12, '0')}`

function rss(): number {
  Bun.gc(true)
  return process.memoryUsage().rss
}

const median = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] as number
const p99 = (values: number[]) => values[Math.floor(values.length * 0.99)] as number

/** Child process: connectors for every token it gets over IPC. */
if (process.argv[2] === 'connectors') {
  const redis = await fakeRedis()
  process.on('message', ({ url, tokens }: { url: string; tokens: string[] }) => {
    for (const token of tokens) runConnector(url, token, redis.url)
  })
  process.send?.({ redis: redis.url })
  await new Promise(() => {})
}

const repository = new MemoryRepository()
const gateway = await runGateway(repository, {
  tickMs: 5_000,
  // The benchmark connects everything from one address, which the limit would slow down.
  clientAddress: () => crypto.randomUUID(),
})

/** Counts what goes over the wire in each direction for the one connector behind it. */
const wire = { toConnector: 0, toServer: 0 }
const proxy = net.createServer((client) => {
  const upstream = net.connect(gateway.port, '127.0.0.1')
  client.setNoDelay()
  upstream.setNoDelay()
  client.on('data', (chunk) => {
    wire.toServer += chunk.length
  })
  upstream.on('data', (chunk) => {
    wire.toConnector += chunk.length
  })
  client.pipe(upstream).pipe(client)
})
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const proxyUrl = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`

let redisUrl = ''
const child = Bun.spawn([process.execPath, import.meta.path, 'connectors'], {
  stdout: 'ignore',
  ipc: (message: { redis: string }) => {
    redisUrl = message.redis
  },
})
await until(() => redisUrl !== '', 'child process', 20_000)

child.send({ url: proxyUrl, tokens: [repository.allow(connectionId(0))] })
await until(() => gateway.hub.size === 1, 'first connector', 20_000)
let connected = 1
let baseline = rss()
for (const count of COUNTS) {
  const tokens: string[] = []
  for (; connected < count; connected += 1) tokens.push(repository.allow(connectionId(connected)))
  const from = count === COUNTS[0] ? 1 : (COUNTS[0] as number)
  child.send({ url: gateway.url, tokens })
  await until(() => gateway.hub.size === count, `${count} connectors`, 60_000)
  await Bun.sleep(1_000)
  const now = rss()
  console.log(
    `${count} connectors: server RSS ${(now / 1024 / 1024).toFixed(1)} MiB, ${((now - baseline) / 1024 / (count - from)).toFixed(1)} KiB for each new one`
  )
  baseline = now
}

const cpu = process.cpuUsage()
const beforeIdle = { ...wire }
await Bun.sleep(IDLE_MS)
const used = process.cpuUsage(cpu)
console.log(
  `${connected} idle connectors for ${IDLE_MS / 1_000} s: ${((used.user + used.system) / 10 / IDLE_MS).toFixed(2)} % of one CPU; one connector received ${wire.toConnector - beforeIdle.toConnector} bytes and sent ${wire.toServer - beforeIdle.toServer}`
)

const direct = new Redis(redisUrl)
const tunneled = new Redis({ Connector: createIoRedisConnector(connectionId(0), gateway.hub) })
await Promise.all([direct.ping(), tunneled.ping()])

async function latency(redis: Redis): Promise<string> {
  const times: number[] = []
  for (let i = 0; i < PINGS; i += 1) {
    const start = performance.now()
    await redis.ping()
    times.push(performance.now() - start)
  }
  return `median ${median(times).toFixed(3)} ms, p99 ${p99(times).toFixed(3)} ms`
}
console.log(`PING directly:            ${await latency(direct)}`)
const before = { ...wire }
console.log(`PING through the tunnel:  ${await latency(tunneled)}`)
console.log(
  `Bytes per PING (14 command + 7 reply): ${((wire.toConnector - before.toConnector) / PINGS).toFixed(1)} to the connector, ${((wire.toServer - before.toServer) / PINGS).toFixed(1)} from it`
)

const large = 'x'.repeat(1024 * 1024)
const beforeLarge = { ...wire }
const startedAt = performance.now()
for (let i = 0; i < 20; i += 1) await tunneled.echo(large)
const seconds = (performance.now() - startedAt) / 1_000
const payload = 20 * large.length
console.log(
  `1 MiB values: ${((2 * payload) / seconds / 1024 / 1024).toFixed(0)} MiB/s both ways together, overhead ${(((wire.toServer - beforeLarge.toServer) / payload - 1) * 100).toFixed(3)} % from the connector`
)
tunneled.disconnect()
direct.disconnect()

child.kill()
await gateway.stop()
process.exit(0)
