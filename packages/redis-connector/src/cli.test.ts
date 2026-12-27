import { afterEach, describe, expect, test } from 'bun:test'
import net from 'node:net'

const cleanup: Array<() => unknown> = []
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run()
})

/** `node` is what runs it in the image, but signals work the same way in both. */
function run(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/cli.ts`, ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  cleanup.push(() => child.kill('SIGKILL'))
  return child
}

/** Accepts connections and never answers. */
async function silentRedis(): Promise<{ url: string; asked: Promise<void> }> {
  const sockets: net.Socket[] = []
  let onAsked = () => {}
  const asked = new Promise<void>((resolve) => {
    onAsked = resolve
  })
  const server = net.createServer((socket) => {
    sockets.push(socket)
    socket.on('error', () => {})
    socket.once('data', onAsked)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return { url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`, asked }
}

const TOKEN = `dbrc_01890a5d-ac96-774b-bcce-b302099a8057_${'s'.repeat(43)}`

describe('command line', () => {
  test('--help names every variable', async () => {
    const help = await new Response(run(['--help']).stdout).text()
    const config = await Bun.file(`${import.meta.dir}/config.ts`).text()
    const names = new Set(config.match(/(?<=')(?:DURABULL|REDIS)_[A-Z_]+(?=')/g))
    expect(names.size).toBeGreaterThan(5)
    for (const name of names) expect(help).toContain(name)
  })

  // As process 1 of a container a signal without a handler is ignored, not deadly.
  test.each([
    ['SIGTERM', [], 0],
    ['SIGINT', [], 0],
    // Nothing was tested, so this is no success.
    ['SIGTERM', ['--check'], 1],
  ] as const)('%s while Redis does not answer ends %p at once', async (signal, args, code) => {
    const redis = await silentRedis()
    const child = run([...args], {
      DURABULL_CONNECTOR_TOKEN: TOKEN,
      DURABULL_URL: 'https://127.0.0.1:1',
      REDIS_URL: redis.url,
    })
    await redis.asked
    const before = performance.now()
    child.kill(signal)
    await child.exited
    expect(child.signalCode).toBeNull()
    expect(child.exitCode).toBe(code)
    // The check itself gives up after 8 seconds.
    expect(performance.now() - before).toBeLessThan(5_000)
  })
})
