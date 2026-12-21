/**
 * Entry point of the Durabull container. One ahead-of-time compiled executable
 * plays every role the container needs, so the image ships no node_modules and
 * no second runtime:
 *
 *   durabull                 API, MCP, OAuth metadata, ingest proxy and background jobs
 *   durabull demo-workload   generates live traffic for the public demo workspace
 *   durabull demo-seed       wipes and reseeds the public demo Redis, then exits
 *
 * Every import path must stay a literal: the compiler only includes code it can see.
 */
const role = process.argv[2] ?? 'server'

switch (role) {
  case 'server': {
    const { startServer } = await import('./server')
    await startServer()
    break
  }
  case 'demo-workload':
    await import('../../../packages/fleet-demo-workload/src/index')
    break
  case 'demo-seed':
    await import('../../scripts/seed-demo-account')
    break
  default:
    console.error(`Unknown role "${role}". Expected server, demo-workload or demo-seed.`)
    process.exit(64)
}

export {}
