const HOSTED_ORIGIN = 'https://app.durabull.io'

/** The command a customer pastes. The Durabull address is only needed when it is not the default. */
export function connectorCommand(
  runner: 'docker' | 'bunx',
  token: string,
  origin: string = window.location.origin
): string {
  const variables = [
    `DURABULL_CONNECTOR_TOKEN=${token}`,
    'REDIS_URL=redis://your-redis:6379',
    ...(origin === HOSTED_ORIGIN ? [] : [`DURABULL_URL=${origin}`]),
  ]
  return runner === 'docker'
    ? [
        'docker run -d --name durabull-connector --restart unless-stopped',
        ...variables.map((variable) => `  -e ${variable}`),
        '  ghcr.io/durabullhq/redis-connector:1',
      ].join(' \\\n')
    : [...variables, 'bunx @durabull/redis-connector@1'].join(' \\\n')
}
