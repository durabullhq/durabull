import {
  type ActivityDetail,
  type ActivityOutcome,
  type ActivitySource,
  activityRepository,
  type NewOrganizationActivity,
  uuidv7,
} from '@durabull/dal'
import { isAuthlessMode } from '../lib/authless'
import { trackBackgroundTask } from '../lib/background-tasks'
import { type ActivityAction, isRoutine } from './catalog'

/** Routine actions listed one by one per person and hour. Further ones share one counted entry. */
export const ROUTINE_ENTRIES_PER_HOUR = 200
/** The same for everything else. Far above what a person does, so only a script reaches it. */
export const ENTRIES_PER_HOUR = 2_000
/** Of the 10 connections in the pool. A log that is stuck must not hold up the product. */
const MAX_WRITES_AT_ONCE = 2
/** Writes that may be under way or waiting. Later ones are counted as lost instead. */
const MAX_PENDING_WRITES = 200
const RETRY_DELAY_MS = 1_000
const MAX_TRACKED = 5_000
const MAX_TEXT_LENGTH = 200
const HOUR_MS = 60 * 60 * 1000
const FOREIGN_KEY_VIOLATION = '23503'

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

let pendingWrites = 0
let activeWrites = 0
const waitingWrites: Array<() => void> = []
let budgetHour = 0
const budgets = new Map<string, { routine: number; other: number; summaryId: string | null }>()
const lost = new Map<string, number>()

export function resetActivityRecorderForTests(): void {
  pendingWrites = 0
  budgetHour = 0
  budgets.clear()
  lost.clear()
}

/** Names come from customers: bound them and drop what PostgreSQL or a table cell cannot hold. */
export function cleanActivityText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value
    .slice(0, MAX_TEXT_LENGTH * 4)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\p{Cs}/gu, '')
    .trim()
  const characters = [...text]
  if (characters.length <= MAX_TEXT_LENGTH) return text || null
  return `${characters.slice(0, MAX_TEXT_LENGTH - 1).join('')}…`
}

function cleanDetail(detail: ActivityInput['detail']): ActivityDetail | null {
  const kept = Object.entries(detail ?? {}).filter(
    ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0)
  )
  return kept.length > 0 ? (Object.fromEntries(kept) as ActivityDetail) : null
}

/** Null while the person is within the hour's budget, else the id of their summary entry. */
function summaryFor(input: ActivityInput, now: number): string | null {
  const hour = Math.floor(now / HOUR_MS)
  if (hour !== budgetHour || budgets.size >= MAX_TRACKED) {
    budgets.clear()
    budgetHour = hour
  }
  const key = `${input.organizationId}:${input.actor?.id ?? ''}`
  const budget = budgets.get(key) ?? { routine: 0, other: 0, summaryId: null }
  budgets.set(key, budget)
  // Counted apart, so retries never use up the room for a purge. Refused attempts change nothing.
  if (isRoutine(input.action) || input.outcome === 'refused') {
    if (++budget.routine <= ROUTINE_ENTRIES_PER_HOUR) return null
  } else if (++budget.other <= ENTRIES_PER_HOUR) return null
  budget.summaryId ??= uuidv7()
  return budget.summaryId
}

/**
 * Adds an entry to the organization's activity log. Returns at once and never throws: the action
 * has already happened, so a log that cannot be written must not turn it into an error. A failed
 * write is tried once more, then counted, and the count is shown in the log with the next entry.
 */
export function recordActivity(input: ActivityInput): void {
  // One local user: "who" has a single answer, and nobody else could read it.
  if (isAuthlessMode()) return
  const now = new Date()
  const entry = {
    id: uuidv7(),
    createdAt: now,
    organizationId: input.organizationId,
    source: input.source,
    actorId: input.actor?.id ?? null,
    actorName: cleanActivityText(input.actor?.name),
    action: input.action,
    outcome: input.outcome ?? 'success',
    connectionId: cleanActivityText(input.connectionId),
    connectionName: cleanActivityText(input.connectionName),
    queueName: cleanActivityText(input.queueName),
    targetId: cleanActivityText(input.targetId),
    targetName: cleanActivityText(input.targetName),
    count: input.count ?? null,
    detail: cleanDetail(input.detail),
  } satisfies NewOrganizationActivity

  if (pendingWrites >= MAX_PENDING_WRITES) {
    noteLostActivity(input.organizationId)
    return
  }
  const summaryId = summaryFor(input, now.getTime())
  pendingWrites += 1
  // Tracked, so a normal shutdown waits for it.
  void trackBackgroundTask(async () => {
    try {
      if (summaryId) {
        await withWriteSlot(() =>
          activityRepository.addToSummary({
            id: summaryId,
            createdAt: now,
            organizationId: entry.organizationId,
            source: entry.source,
            actorId: entry.actorId,
            actorName: entry.actorName,
            action: 'activity.limited' satisfies ActivityAction,
          })
        )
      } else {
        await writeWithRetry(entry)
      }
      await reportLost(entry.organizationId)
    } catch (error) {
      // The organization was deleted meanwhile, and its log with it.
      if (errorCode(error) === FOREIGN_KEY_VIOLATION) return
      noteLostActivity(entry.organizationId)
      logActivityError(
        `Could not record ${entry.action} (organization ${entry.organizationId})`,
        error
      )
    } finally {
      pendingWrites -= 1
    }
  })
}

/** Waits for one of the few writes that may run at once. */
async function withWriteSlot<T>(write: () => Promise<T>): Promise<T> {
  // A finished write hands its slot to the first one waiting.
  if (activeWrites >= MAX_WRITES_AT_ONCE) {
    await new Promise<void>((resolve) => waitingWrites.push(resolve))
  } else activeWrites += 1
  try {
    return await write()
  } finally {
    const next = waitingWrites.shift()
    if (next) next()
    else activeWrites -= 1
  }
}

async function writeWithRetry(entry: NewOrganizationActivity): Promise<void> {
  try {
    await withWriteSlot(() => activityRepository.record(entry))
  } catch (error) {
    if (errorCode(error) === FOREIGN_KEY_VIOLATION) throw error
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    await withWriteSlot(() => activityRepository.record(entry))
  }
}

/** Remembers that an entry is missing, so the log can say so once it can be written again. */
export function noteLostActivity(organizationId: string): void {
  if (!lost.has(organizationId) && lost.size >= MAX_TRACKED) return
  lost.set(organizationId, (lost.get(organizationId) ?? 0) + 1)
}

async function reportLost(organizationId: string): Promise<void> {
  const count = lost.get(organizationId)
  if (!count) return
  lost.delete(organizationId)
  try {
    await withWriteSlot(() =>
      activityRepository.record({
        organizationId,
        source: 'system',
        action: 'activity.lost' satisfies ActivityAction,
        outcome: 'failed',
        count,
      })
    )
  } catch {
    lost.set(organizationId, (lost.get(organizationId) ?? 0) + count)
  }
}

/** Logs the driver's code only: its message quotes the query's values, such as names and emails. */
export function logActivityError(message: string, error: unknown): void {
  console.error(`[activity] ${message}:`, errorCode(error) ?? 'unknown error')
}

export function errorCode(error: unknown): string | null {
  for (let current = error; current && typeof current === 'object'; ) {
    const { code, cause } = current as { code?: unknown; cause?: unknown }
    if (typeof code === 'string') return code
    current = cause
  }
  return null
}
