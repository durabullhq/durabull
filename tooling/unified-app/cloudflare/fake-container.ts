import { ACTIVATE_PATH, type ContainerStatus, READY_PATH } from './contract'

export interface FakeOptions {
  /** Starts that exit immediately before one succeeds. */
  crashes?: number
  bootMs?: number
  ignoresSigterm?: boolean
}

/** Behaves like `ctx.container`, including its refusal to run two at once. */
export class FakeContainer {
  running = false
  images = { app: 'app@sha256:1' }
  log: string[] = []
  starts: ContainerStartupOptions[] = []
  hung = false
  status: ContainerStatus = { pending: 0, held: true, demo: 'off' }
  respond: (request: Request) => Promise<Response> = async () => new Response('ok')
  #bootedAt = 0
  #exit: PromiseWithResolvers<void> | null = null
  crashes: number

  constructor(readonly options: FakeOptions = {}) {
    this.crashes = options.crashes ?? 0
  }

  start(options: ContainerStartupOptions) {
    if (this.running) throw new Error('already running')
    this.log.push('start')
    this.starts.push(options)
    this.running = true
    this.status = { ...this.status, held: true }
    this.#exit = Promise.withResolvers()
    this.#exit.promise.catch(() => {})
    this.#bootedAt = Date.now() + (this.options.bootMs ?? 5)
    if (this.crashes > 0) {
      this.crashes -= 1
      queueMicrotask(() => this.exit(1))
    }
  }
  monitor() {
    return this.#exit?.promise ?? Promise.resolve()
  }
  exit(code: number) {
    this.running = false
    if (code === 0) this.#exit?.resolve()
    else this.#exit?.reject(Object.assign(new Error(`exit ${code}`), { exitCode: code }))
  }
  signal(signal: number) {
    this.log.push(`signal ${signal}`)
    if (!this.options.ignoresSigterm) setTimeout(() => this.exit(0), 5)
  }
  async destroy() {
    this.log.push('destroy')
    this.exit(0)
  }
  async setInactivityTimeout() {}
  getTcpPort() {
    return {
      fetch: async (input: string | Request) => {
        const request = new Request(input)
        if (!this.running || Date.now() < this.#bootedAt) throw new Error('not listening')
        if (this.hung) return new Promise<Response>(() => {})
        const { pathname } = new URL(request.url)
        if (pathname === READY_PATH) return Response.json(this.status)
        if (pathname === ACTIVATE_PATH) {
          this.log.push('activate')
          this.status.held = false
          return new Response(null, { status: 204 })
        }
        this.log.push(`${request.method} ${request.url}`)
        return this.respond(request)
      },
    }
  }
}
