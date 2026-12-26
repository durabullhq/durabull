import { PassThrough } from 'node:stream'
import type { RedisOptions } from 'ioredis'
import { connectorHub } from './hub'
import { StreamAbortError } from './resp-scanner'
import { busyError, offlineError, type TunnelStream } from './tunnel-stream'

/**
 * The `Connector` option for ioredis. Being an option, it survives `duplicate()`, so clients that
 * BullMQ derives go through the tunnel too. The connection id is fixed here, not read from a URL.
 */
export function createIoRedisConnector(
  connectionId: string,
  hub = connectorHub
): NonNullable<RedisOptions['Connector']> {
  class PrivateRedisConnector {
    connecting = false
    /** ioredis reports this when it is handed a stream that is already closed. */
    firstError?: Error
    private stream: TunnelStream | null = null

    check(): boolean {
      return true
    }

    async connect(): Promise<unknown> {
      // ioredis would now send commands without a reply again, and Redis may have run them already. A
      // rejection makes it give up and fail them. Here, so that it holds for `duplicate()` too.
      if (this.stream?.lostCommands) {
        throw new StreamAbortError('The connection ended before Redis replied')
      }
      this.connecting = true
      this.stream = hub.openStream(connectionId)
      if (this.stream) return this.stream
      this.firstError = hub.isOnline(connectionId) ? busyError() : offlineError()
      // Not a rejection: ioredis retries after a closed stream, but gives up after a rejection.
      const closed = new PassThrough().destroy()
      return Object.assign(closed, { connecting: false, setNoDelay() {}, setKeepAlive() {} })
    }

    disconnect(): void {
      this.connecting = false
      this.stream?.end()
      // A peer without credit would keep the last bytes, and so the stream, forever.
      const { stream } = this
      const timer = setTimeout(() => stream?.destroy(), 2_000)
      timer.unref?.()
      if (!stream || stream.destroyed) clearTimeout(timer)
      else stream.once('close', () => clearTimeout(timer))
    }
  }
  return PrivateRedisConnector as unknown as NonNullable<RedisOptions['Connector']>
}
