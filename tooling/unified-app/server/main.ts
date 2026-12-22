/**
 * Entry point of the Durabull container: API, MCP, OAuth metadata, ingest proxy and
 * background jobs in one ahead-of-time compiled executable, so the image ships no
 * node_modules and no second runtime.
 *
 * Every import path must stay a literal: the compiler only includes code it can see.
 */
try {
  const { startServer } = await import('./server')
  await startServer()
} catch (error) {
  // The API logs uncaught errors and carries on, which is right once it serves requests.
  // Before that it would leave a process that never listens and is never replaced.
  console.error('[startup] Failed:', error)
  process.exit(1)
}

export {}
