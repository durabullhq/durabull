const CR = 0x0d
const LF = 0x0a
const HEADER_LIMIT = 32
const LINE_LIMIT = 64 * 1024
const DEPTH_LIMIT = 32
/** What one parsed element costs in memory beyond its bytes. */
export const ELEMENT_COST = 128
/** An error reply of four bytes becomes an Error object with a stack trace, about 600 bytes. */
export const ERROR_COST = 1024
/**
 * The least any piece of data costs. Each stays a buffer of its own until its reply is complete, about
 * 200 bytes for a single one. Pieces of a normal size are charged by their bytes alone.
 */
export const MIN_CHUNK_COST = 512

/** Durabull gave up on a stream. Sending its commands again would only end the same way. */
export class StreamAbortError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StreamAbortError'
  }
}

/**
 * Follows a RESP2 byte stream without building values, to know where each top-level value ends and
 * what it will cost, before ioredis buffers it. Finds line ends exactly like redis-parser does, so
 * the two cannot be made to disagree.
 */
export class RespScanner {
  /** Finished top-level values. */
  completed = 0
  /** Cost of the unfinished top-level value so far. */
  cost = 0
  /** Cost of everything so far. */
  totalCost = 0

  private readonly open: number[] = []
  private skip = 0
  private header = ''
  private lineBytes = 0
  private expectLf = false

  constructor(
    private readonly maxCost: number,
    /** Called at the first byte of a top-level value. */
    private readonly onStart?: () => void
  ) {}

  push(chunk: Buffer): void {
    this.add(Math.max(0, MIN_CHUNK_COST - chunk.length))
    // The parser copies the unfinished line together with every new piece and searches it again.
    this.add(this.lineBytes)
    let i = 0
    while (i < chunk.length) {
      if (this.skip > 0) {
        const taken = Math.min(this.skip, chunk.length - i)
        this.skip -= taken
        i += taken
        this.add(taken)
        if (this.skip === 0) this.finishValue()
        continue
      }
      if (this.expectLf) {
        if (chunk[i] !== LF) throw new StreamAbortError('Malformed reply')
        i += 1
        this.expectLf = false
        this.add(1)
        this.finishLine()
        continue
      }
      if (this.lineBytes === 0 && this.open.length === 0) {
        this.onStart?.()
      }
      const cr = chunk.indexOf(CR, i)
      const end = cr < 0 ? chunk.length : cr
      if (this.header.length < HEADER_LIMIT) {
        this.header += chunk.toString(
          'latin1',
          i,
          Math.min(end, i + HEADER_LIMIT - this.header.length)
        )
      }
      this.lineBytes += end - i
      if (this.lineBytes > LINE_LIMIT) throw new StreamAbortError('Malformed reply')
      this.add(end - i)
      i = end
      if (cr >= 0) {
        if (this.lineBytes === 0) throw new StreamAbortError('Malformed reply')
        i += 1
        this.add(1)
        this.expectLf = true
      }
    }
  }

  private add(cost: number): void {
    this.cost += cost
    this.totalCost += cost
    if (this.cost > this.maxCost) throw new StreamAbortError('Reply too large')
  }

  private finishLine(): void {
    const { header } = this
    this.header = ''
    this.lineBytes = 0
    switch (header[0]) {
      case '-':
        this.add(ERROR_COST)
        this.finishValue()
        return
      case '+':
      case ':':
        this.finishValue()
        return
      case '$': {
        const length = this.length(header)
        if (length < 0) {
          this.finishValue()
          return
        }
        if (this.cost + length > this.maxCost) throw new StreamAbortError('Reply too large')
        this.skip = length + 2
        return
      }
      case '*': {
        const count = this.length(header)
        if (count <= 0) {
          this.finishValue()
          return
        }
        // The parser allocates the whole array now, so all of it counts now.
        this.add(count * ELEMENT_COST)
        if (this.open.length >= DEPTH_LIMIT) throw new StreamAbortError('Reply nested too deeply')
        this.open.push(count)
        return
      }
      default:
        throw new StreamAbortError('Malformed reply')
    }
  }

  private length(header: string): number {
    const digits = header.slice(1)
    if (digits === '-1') return -1
    if (!/^\d{1,10}$/.test(digits)) throw new StreamAbortError('Malformed reply')
    return Number(digits)
  }

  private finishValue(): void {
    while (this.open.length > 0) {
      const top = this.open.length - 1
      const remaining = (this.open[top] as number) - 1
      this.open[top] = remaining
      if (remaining > 0) return
      this.open.pop()
    }
    this.completed += 1
    this.cost = 0
  }
}
