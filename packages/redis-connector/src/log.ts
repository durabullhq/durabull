export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug(message: string): void
}

export function createLogger(debug: boolean): Logger {
  const write = (level: string, message: string) => {
    const line = `${new Date().toISOString()} ${level} ${message}\n`
    if (level === 'info ' || level === 'debug') process.stdout.write(line)
    else process.stderr.write(line)
  }
  return {
    info: (message) => write('info ', message),
    warn: (message) => write('warn ', message),
    error: (message) => write('error', message),
    debug: (message) => {
      if (debug) write('debug', message)
    },
  }
}
