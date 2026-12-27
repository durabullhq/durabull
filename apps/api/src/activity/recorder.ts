import {
  type ActivityDetail,
  type ActivityOutcome,
  type ActivitySource,
  activityRepository,
  type NewOrganizationActivity,
  uuidv7,
} from '@durabull/dal'
import { isAuthlessMode } from '../lib/authless'
import { onServerShutdown, trackBackgroundTask } from '../lib/background-tasks'
import { BatchedWriter, errorCode, isOwnerGone, isRefusedByDatabase } from '../lib/batched-writer'
import { type ActivityAction, activityLabel, entriesPerHour } from './catalog'

const MAX_TEXT_LENGTH = 200
const MAX_LIST_LENGTH = 20
/** Of one entry as JSON. Ordinary entries have a few hundred bytes. */
export const MAX_ENTRY_BYTES = 4_096
/** Hourly limits remembered at once. A forgotten one starts at zero again. */
const MAX_TRACKED = 5_000
/** Unwritten counts at once, each of about 1 KB. One is needed per organization, person and action. */
const MAX_UNWRITTEN_COUNTS = 1_000
const MAX_COUNTS_PER_WRITE = 100
/** Counts are collected in memory and written together. */
const COUNT_WRITE_INTERVAL_MS = 5_000
const HOUR_MS = 60 * 60 * 1000

export interface ActivityInput {
  organizationId: string
  source: ActivitySource
  /** Null when Durabull acted itself. */
  actor: { id: string; name: string | null } | null
  action: ActivityAction
  outcome?: ActivityOutcome
  connectionId?: string | null
  connectionName?: string | null
  queueName?: string | null
  targetId?: string | null
  targetName?: string | null
  count?: number | null
  detail?: ActivityDetail | null
}

type Entry = NewOrganizationActivity & { id: string; createdAt: Date }
type CountEntry = Entry & { count: number }

/**
 * At most 1,000 entries of 4 KB wait, so about 4 MB. One connection of the 10 in the pool writes
 * them and one more the counts: a log that is stuck must not hold up the product.
 */
const entries = new BatchedWriter<Entry>({
  write: (batch) => activityRepository.record(batch),
  onFailed: (entry, error) => {
    // The organization was deleted meanwhile, and its log with it.
    if (isOwnerGone(error)) return
    noteLostActivity(entry.organizationId)
    logActivityError(
      `Could not record ${entry.action} (organization ${entry.organizationId})`,
      error
    )
  },
  writers: 1,
  batchSize: 100,
  places: 1_000,
  placesPerOwner: 300,
  ordinaryPlaces: 600,
  ordinaryPlacesPerOwner: 200,
})

let budgetHour = 0
/**
 * Entries this hour per organization, person and action, and those that count the rest: one for
 * each outcome, so a refused attempt is never counted as something that happened.
 */
const budgets = new Map<
  string,
  { used: number; countIds: Partial<Record<ActivityOutcome, string>> }
>()
const lostIds = new Map<string, string>()
/** Added to their entries with the next write of counts, by the id of the entry. */
const unwrittenCounts = new Map<string, CountEntry>()
let countsBeingWritten = 0
let countTimer: ReturnType<typeof setTimeout> | null = null
let countWrite: Promise<void> | null = null

onServerShutdown(() => writeCounts())

export function resetActivityRecorderForTests(): void {
  budgetHour = 0
  budgets.clear()
  lostIds.clear()
  unwrittenCounts.clear()
}

/** Names come from customers: bound them and drop what PostgreSQL or a table cell cannot hold. */
export function cleanActivityText(value: unknown, maxLength = MAX_TEXT_LENGTH): string | null {
  if (typeof value !== 'string') return null
  const text = value
    .slice(0, maxLength * 4)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\p{Cs}/gu, '')
    .trim()
  const characters = [...text]
  if (characters.length > maxLength) characters.splice(maxLength - 1, Number.POSITIVE_INFINITY, '…')
  // Joined again also when nothing was cut: a part of a string keeps all of it in memory.
  return characters.join('') || null
}

function cleanDetail(
  detail: ActivityInput['detail'],
  maxLength: number,
  maxItems: number
): ActivityDetail | null {
  const text = (value: unknown) => cleanActivityText(value, maxLength) ?? undefined
  const list = (values: unknown) => {
    if (!Array.isArray(values)) return undefined
    const kept = new Set<string>()
    for (const value of values) {
      const item = text(value)
      if (item) kept.add(item)
      if (kept.size === maxItems) break
    }
    return kept.size > 0 ? [...kept] : undefined
  }
  const cleaned: ActivityDetail = {
    changed: list(detail?.changed),
    from: text(detail?.from),
    to: text(detail?.to),
    statuses: list(detail?.statuses),
    failed: typeof detail?.failed === 'number' ? detail.failed : undefined,
    unfinished: typeof detail?.unfinished === 'number' ? detail.unfinished : undefined,
  }
  const kept = Object.entries(cleaned).filter(([, value]) => value !== undefined)
  return kept.length > 0 ? (Object.fromEntries(kept) as ActivityDetail) : null
}

/** What is stored, whatever the source. Only text is shortened, so no part is ever missing. */
function toEntry(input: ActivityInput, createdAt: Date): Entry {
  const fit = (maxLength: number, maxItems: number): Entry => {
    const text = (value: unknown) => cleanActivityText(value, maxLength)
    return {
      id: uuidv7(),
      createdAt,
      organizationId: input.organizationId,
      source: input.source,
      actorId: text(input.actor?.id),
      actorName: text(input.actor?.name),
      action: input.action,
      outcome: input.outcome ?? 'success',
      connectionId: text(input.connectionId),
      connectionName: text(input.connectionName),
      queueName: text(input.queueName),
      targetId: text(input.targetId),
      targetName: text(input.targetName),
      count: input.count ?? null,
      detail: cleanDetail(input.detail, maxLength, maxItems),
    }
  }
  const entry = fit(MAX_TEXT_LENGTH, MAX_LIST_LENGTH)
  // Only long names in every field, in a script of several bytes per character, get here.
  return Buffer.byteLength(JSON.stringify(entry)) <= MAX_ENTRY_BYTES ? entry : fit(40, 8)
}

function newHour(now: number): void {
  const hour = Math.floor(now / HOUR_MS)
  if (hour === budgetHour) return
  budgetHour = hour
  budgets.clear()
  lostIds.clear()
}

/** Makes room by forgetting the oldest. */
function setBounded<T>(map: Map<string, T>, key: string, value: T): T {
  if (map.size >= MAX_TRACKED && !map.has(key)) {
    for (const oldest of map.keys()) {
      map.delete(oldest)
      break
    }
  }
  map.set(key, value)
  return value
}

/**
 * Adds an entry to the organization's activity log. Returns at once and never throws: the action
 * has already happened, so a log that cannot be written must not turn it into an error. A failed
 * write is tried once more, then counted, and the count is shown in the log.
 */
export function recordActivity(input: ActivityInput): void {
  // One local user: "who" has a single answer, and nobody else could read it.
  if (isAuthlessMode()) return
  const now = new Date()
  newHour(now.getTime())
  const entry = toEntry(input, now)
  const limit = entriesPerHour(input.action, input.outcome === 'refused')
  if (limit === null) {
    if (!entries.add(entry, entry.organizationId, false)) noteLostActivity(entry.organizationId)
    return
  }
  // Per action, so that many retries never hide something else the person did.
  const key = [entry.organizationId, entry.actorId, entry.action, limit].join('\n')
  const budget = budgets.get(key) ?? setBounded(budgets, key, { used: 0, countIds: {} })
  if (budget.used < limit && entries.add(entry, entry.organizationId, true)) {
    budget.used += 1
    return
  }
  // Above the limit, or no place left: counted, but not listed one by one.
  const outcome = input.outcome ?? 'success'
  budget.countIds[outcome] ??= uuidv7()
  addCount(budget.countIds[outcome], {
    organizationId: entry.organizationId,
    source: entry.source,
    actorId: entry.actorId,
    actorName: entry.actorName,
    action: 'activity.limited' satisfies ActivityAction,
    outcome,
    targetName: activityLabel(input.action, outcome),
  })
}

/** Remembers that an entry is missing, so the log can say so once it can be written again. */
export function noteLostActivity(organizationId: string): void {
  if (isAuthlessMode()) return
  newHour(Date.now())
  addCount(lostIds.get(organizationId) ?? setBounded(lostIds, organizationId, uuidv7()), {
    organizationId,
    source: 'system',
    action: 'activity.lost' satisfies ActivityAction,
    outcome: 'failed',
  })
}

function addCount(id: string, entry: Omit<NewOrganizationActivity, 'id' | 'count'>): void {
  const known = unwrittenCounts.get(id)
  if (known) known.count += 1
  else if (unwrittenCounts.size < MAX_UNWRITTEN_COUNTS) {
    unwrittenCounts.set(id, { createdAt: new Date(), ...entry, id, count: 1 })
  } else {
    console.error(`[activity] Could not count an entry (organization ${entry.organizationId})`)
  }
  scheduleCounts()
}

function scheduleCounts(): void {
  if (countTimer || unwrittenCounts.size === 0) return
  countTimer = setTimeout(() => {
    countTimer = null
    void writeCounts()
  }, COUNT_WRITE_INTERVAL_MS)
  countTimer.unref()
}

/** Writes the collected counts now. One run at a time, and one row for each entry they are on. */
function writeCounts(): Promise<void> {
  countWrite ??= trackBackgroundTask(async () => {
    try {
      while (unwrittenCounts.size > 0) {
        const batch = [...unwrittenCounts.values()].slice(0, MAX_COUNTS_PER_WRITE)
        for (const { id } of batch) unwrittenCounts.delete(id)
        const count = batch.reduce((sum, entry) => sum + entry.count, 0)
        countsBeingWritten += count
        const kept = await writeCountBatch(batch)
        for (const entry of kept) {
          const newer = unwrittenCounts.get(entry.id)
          unwrittenCounts.set(entry.id, { ...entry, count: entry.count + (newer?.count ?? 0) })
        }
        countsBeingWritten -= count
        if (kept.length > 0) return
      }
    } finally {
      countWrite = null
      scheduleCounts()
    }
  })
  return countWrite
}

/**
 * Returns the counts to keep for the next attempt. After a connection error that is everything
 * not written yet, without trying the rest: each try could wait for a timeout of its own.
 *
 * Known limit: if the database commits but its reply is lost, the next attempt adds the same
 * counts again. A single entry has an id that prevents this, an addition has not.
 */
async function writeCountBatch(batch: CountEntry[]): Promise<CountEntry[]> {
  try {
    await activityRepository.addToCounts(batch)
    return []
  } catch (error) {
    if (!isRefusedByDatabase(error)) {
      logActivityError('Could not write the number of further actions', error)
      return batch
    }
    // An organization deleted meanwhile must not take the others along.
    if (batch.length === 1) return []
    for (const [index, entry] of batch.entries()) {
      const kept = await writeCountBatch([entry])
      if (kept.length > 0) return batch.slice(index)
    }
    return []
  }
}

/** Actions that are in memory only, for the log line of a shutdown that had to give up. */
export function unwrittenActivity(): number {
  let count = entries.size + countsBeingWritten
  for (const entry of unwrittenCounts.values()) count += entry.count
  return count
}

/** Logs the driver's code only: its message quotes the query's values, such as names and emails. */
export function logActivityError(message: string, error: unknown): void {
  console.error(`[activity] ${message}:`, errorCode(error) ?? 'unknown error')
}
