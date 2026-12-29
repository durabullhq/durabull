const postgresUrl = process.env.DURABULL_TEST_POSTGRES_URL

/**
 * For `describe.each`: the embedded database and, with DURABULL_TEST_POSTGRES_URL pointing at a
 * disposable one, PostgreSQL through the driver that production uses.
 */
export const TEST_DATABASES: Array<{ database: string; url: string | undefined }> = [
  { database: 'PGlite', url: undefined },
  ...(postgresUrl ? [{ database: 'PostgreSQL', url: postgresUrl }] : []),
]
