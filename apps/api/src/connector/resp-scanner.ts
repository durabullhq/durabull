const CR = 0x0d
const LF = 0x0a
const HEADER_LIMIT = 32
export const LINE_LIMIT = 64 * 1024
const DEPTH_LIMIT = 32
/** What one parsed element costs in memory beyond its bytes. */
export const ELEMENT_COST = 128
/** An error reply of four bytes becomes an Error object with a stack trace, about 600 bytes. */
export const ERROR_COST = 1024
/**
 * The least any piece of data costs, because each may become a buffer of its own, about 200 bytes for a
 * single one. Pieces of a normal size are charged by their bytes alone.
 */
export const MIN_CHUNK_COST = 512

export const LOST_REPLY = 'The connection ended before Redis replied.'

/**
 * Durabull gave up on a stream. Sending its commands again would only end the same way. The texts are
 * ours, so they are safe to log and to show.
 */
export class StreamAbortError extends Error {
  constructor(
    message: string,
    /** It used too much of something shared, so its organization has to wait before the next one. */
    readonly overLimit = false
  ) {
    super(message)
    this.name = 'StreamAbortError'
  }
}

function tooLarge(): StreamAbortError {
  return new StreamAbortError(
    'Redis sent a reply that is too large for the private Redis connector. One reply can be up to 16 MB.',
    true
  )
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

  /** Bytes seen so far. */
  position = 0
  /** Where the first line or string ended that ended in the last piece, or -1. */
  firstEnd = -1
  /** Where the line or string begins that has not ended yet. */
  elementStart = 0
  /** Its size, once its first line says so. */
  elementSize = 0

  private readonly open: number[] = []
  private skip = 0
  private header = ''
  private lineBytes = 0
  private expectLf = false

  constructor(
    private readonly maxCost: number,
    /** Called at the first byte of a top-level value. */
    private readonly onStart?: () => void,
    /** Called after the last byte of one. */
    private readonly onEnd?: () => void
  ) {}

  push(chunk: Buffer): void {
    const start = this.position
    this.position += chunk.length
    this.firstEnd = -1
    this.add(Math.max(0, MIN_CHUNK_COST - chunk.length))
    let i = 0
    while (i < chunk.length) {
      if (this.skip > 0) {
        const taken = Math.min(this.skip, chunk.length - i)
        this.skip -= taken
        i += taken
        this.add(taken)
        if (this.skip === 0) {
          this.endElement(start + i)
          this.finishValue()
        }
        continue
      }
      if (this.expectLf) {
        if (chunk[i] !== LF) throw new StreamAbortError('Malformed reply')
        i += 1
        this.expectLf = false
        this.add(1)
        this.finishLine()
        if (this.skip === 0) this.endElement(start + i)
        else this.elementSize = start + i - this.elementStart + this.skip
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

  private endElement(at: number): void {
    if (this.firstEnd < 0) this.firstEnd = at
    this.elementStart = at
    this.elementSize = 0
  }

  private add(cost: number): void {
    this.cost += cost
    this.totalCost += cost
    if (this.cost > this.maxCost) throw tooLarge()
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
        if (this.cost + length > this.maxCost) throw tooLarge()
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
    this.onEnd?.()
  }
}
