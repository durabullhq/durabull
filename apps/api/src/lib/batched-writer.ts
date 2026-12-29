import { trackBackgroundTask } from './background-tasks'

const RETRY_DELAY_MS = 1_000

export interface BatchedWriterOptions<T> {
  /** Writes all items or none. Must accept an item again whose first write did arrive. */
  write: (items: T[]) => Promise<void>
  /** Called once for each item that could not be written. */
  onFailed: (item: T, error: unknown) => void
  /** Batches written at the same time. Each holds one database connection. */
  writers: number
  batchSize: number
  /** Places for items that are waiting or being written. */
  places: number
  placesPerOwner: number
  /** How many of those places `ordinary` items may use. The rest stay free for the others. */
  ordinaryPlaces: number
  ordinaryPlacesPerOwner: number
}

interface Use {
  all: number
  ordinary: number
}

interface Waiting<T> {
  item: T
  owner: string
  ordinary: boolean
}

/**
 * A bounded queue in front of a log table. Items that wait together are written by one
 * statement, so few connections keep up with many requests. One owner cannot use up the places
 * of all others, and ordinary items cannot use up those of important ones.
 */
export class BatchedWriter<T> {
  private readonly waiting: Array<Waiting<T>> = []
  private readonly use: Use = { all: 0, ordinary: 0 }
  private readonly owners = new Map<string, Use>()
  private active = 0

  constructor(private readonly options: BatchedWriterOptions<T>) {}

  /** Items that are not in the database yet. */
  get size(): number {
    return this.use.all
  }

  /** False when there is no place for it. */
  add(item: T, owner: string, ordinary: boolean): boolean {
    const { places, placesPerOwner, ordinaryPlaces, ordinaryPlacesPerOwner } = this.options
    const own = this.owners.get(owner) ?? { all: 0, ordinary: 0 }
    if (this.use.all >= places || own.all >= placesPerOwner) return false
    if (
      ordinary &&
      (this.use.ordinary >= ordinaryPlaces || own.ordinary >= ordinaryPlacesPerOwner)
    ) {
      return false
    }
    this.owners.set(owner, own)
    for (const use of [this.use, own]) {
      use.all += 1
      if (ordinary) use.ordinary += 1
    }
    this.waiting.push({ item, owner, ordinary })
    if (this.active < this.options.writers) {
      this.active += 1
      // Tracked, so a normal shutdown waits until the queue is empty.
      void trackBackgroundTask(() => this.run())
    }
    return true
  }

  private async run(): Promise<void> {
    try {
      while (this.waiting.length > 0) {
        const batch = this.waiting.splice(0, this.options.batchSize)
        try {
          await this.write(batch)
        } finally {
          for (const entry of batch) this.free(entry)
        }
      }
    } finally {
      this.active -= 1
    }
  }

  private free({ owner, ordinary }: Waiting<T>): void {
    const own = this.owners.get(owner)
    for (const use of own ? [this.use, own] : [this.use]) {
      use.all -= 1
      if (ordinary) use.ordinary -= 1
    }
    if (own?.all === 0) this.owners.delete(owner)
  }

  /** Tries once more after a moment. An item the database refuses does not take others along. */
  private async write(batch: Array<Waiting<T>>, isRetry = false): Promise<void> {
    try {
      await this.options.write(batch.map(({ item }) => item))
    } catch (error) {
      const parts = isRefusedByDatabase(error) ? split(batch, isOwnerGone(error)) : null
      if (parts) {
        for (const part of parts) await this.write(part, isRetry)
      } else if (isRetry || isRefusedByDatabase(error)) {
        for (const { item } of batch) this.options.onFailed(item, error)
      } else {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
        await this.write(batch, true)
      }
    }
  }
}

/**
 * Two halves, to find what the database refuses in few steps, or null if there is nothing to
 * split. By owner when an owner no longer exists, because then all of its items are refused.
 */
function split<T>(
  batch: Array<Waiting<T>>,
  byOwner: boolean
): [Array<Waiting<T>>, Array<Waiting<T>>] | null {
  if (!byOwner) {
    const half = Math.ceil(batch.length / 2)
    return batch.length > 1 ? [batch.slice(0, half), batch.slice(half)] : null
  }
  const owners = [...new Set(batch.map(({ owner }) => owner))]
  if (owners.length === 1) return null
  const first = new Set(owners.slice(0, Math.ceil(owners.length / 2)))
  return [
    batch.filter(({ owner }) => first.has(owner)),
    batch.filter(({ owner }) => !first.has(owner)),
  ]
}

/** A foreign key to something deleted meanwhile. In a log table that is the organization. */
export function isOwnerGone(error: unknown): boolean {
  return errorCode(error) === '23503'
}

/** Data the database will never accept: PostgreSQL's classes 22 (data) and 23 (constraints). */
export function isRefusedByDatabase(error: unknown): boolean {
  return /^2[23]/.test(errorCode(error) ?? '')
}

/** The driver's code. Its message quotes the query's values, such as names and addresses. */
export function errorCode(error: unknown): string | null {
  for (let current = error; current && typeof current === 'object'; ) {
    const { code, cause } = current as { code?: unknown; cause?: unknown }
    if (typeof code === 'string') return code
    current = cause
  }
  return null
}
