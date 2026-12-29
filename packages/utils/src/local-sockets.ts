/**
 * Whether a connection may go to a Unix socket, which is on the machine Durabull runs on. Whoever
 * hosts Durabull for themselves may use one, but where strangers add connections it is none of
 * theirs: the KV store of the demo accounts (docs/adr/0004) listens on one.
 */
export function allowsLocalSockets(settings: {
  DURABULL_CLOUD?: boolean
  DURABULL_DEMO_HOST?: string
}): boolean {
  return settings.DURABULL_CLOUD !== true && !settings.DURABULL_DEMO_HOST
}
