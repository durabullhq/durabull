import { createHash } from 'node:crypto'

import { type McpAuditRecord, mcpPolicyRepository, uuidv7 } from '@durabull/dal'
import { MCP_TOOL_ACTIONS } from '../../activity/catalog'
import { cleanActivityText, MAX_ENTRY_BYTES, noteLostActivity } from '../../activity/recorder'
import { BatchedWriter, errorCode } from '../../lib/batched-writer'

import {
  mcpAnalyticsContext,
  type McpAnalyticsContext,
} from '../observability/mcp-analytics-context'
import { recordMcpTelemetry } from '../observability/mcp-telemetry'

export type McpAuditResponseClass = 'policy_denied' | 'rate_limited' | 'success' | 'tool_error'

export interface McpAuditEventInput {
  correlationId: string
  principalType: 'delegated_user' | 'service_account'
  principalId: string
  userId?: string | null
  organizationId?: string | null
  connectionId?: string | null
  toolName: string
  requiredScopes: string[]
  granted: boolean
  denialReason?: string | null
  inputHash?: string | null
  responseClass?: McpAuditResponseClass | null
  /** Set for tools that change something, which the organization's activity log lists. */
  change?: McpChange
}

export interface McpChange {
  oauthClientId: string | null
  queueName: string | null
  targetId: string | null
  /** Only an organization the caller was found to have access to. */
  organizationId: string | null
}

/** What the activity log needs about a call, or undefined for a tool that only reads. */
export function describeMcpChange(
  toolName: string,
  args: Record<string, unknown>,
  caller: { clientId: string | null; organizationId: string | null }
): McpChange | undefined {
  if (!Object.hasOwn(MCP_TOOL_ACTIONS, toolName)) return undefined
  // Only what the tool itself uses. It ignores anything else a caller adds.
  const action = MCP_TOOL_ACTIONS[toolName]
  const target = action.startsWith('job.')
    ? args.jobId
    : action.startsWith('alert.rule_')
      ? args.ruleId
      : action.startsWith('alert.')
        ? args.eventId
        : null
  return {
    oauthClientId: caller.clientId,
    queueName: action.startsWith('alert.') ? null : cleanActivityText(args.queueName),
    targetId: cleanActivityText(target),
    organizationId: caller.organizationId,
  }
}

const AUDIT_DROP_LOG_INTERVAL = 100
let droppedAuditEvents = 0

/** Without the input itself, whose texts have no limit. */
interface WaitingEvent {
  record: McpAuditRecord
  userId: string | null | undefined
  context: McpAnalyticsContext | undefined
}

/**
 * At most 1,000 events of 4 KB wait, so about 4 MB, and two of the 10 connections in the pool
 * write them, so a stuck table does not hold up everything else. Reads and denied calls cannot
 * take the places of changes, nor one organization those of all others.
 */
const auditEvents = new BatchedWriter<WaitingEvent>({
  write: (batch) => mcpPolicyRepository.createAuditEvents(batch.map(({ record }) => record)),
  onFailed: (event, error) => {
    // The message would quote the row's values.
    console.error('[mcp-audit] failed to write audit event:', errorCode(error) ?? 'unknown error')
    reportUnwritten('audit_write_failed', event)
  },
  writers: 2,
  batchSize: 100,
  places: 1_000,
  placesPerOwner: 400,
  ordinaryPlaces: 750,
  ordinaryPlacesPerOwner: 250,
})

/** Audit events that are in memory only, for the log line of a shutdown that had to give up. */
export function unwrittenMcpAuditEvents(): number {
  return auditEvents.size
}

function reportUnwritten(
  signal: 'audit_write_failed' | 'audit_dropped',
  { record, userId, context }: WaitingEvent
): void {
  const organizationId = record.organizationId ?? record.change?.organizationId
  if (record.change && organizationId) noteLostActivity(organizationId)
  mcpAnalyticsContext.run(context, () =>
    recordMcpTelemetry({
      signal,
      toolName: record.toolName,
      principalId: record.principalId,
      principalType: record.principalType,
      userId,
      organizationId: record.organizationId,
      correlationId: record.correlationId,
    })
  )
}

/** What is stored. The caller chooses the request id, the connection, the queue and the item. */
function toRecord(input: McpAuditEventInput): McpAuditRecord {
  const id = uuidv7()
  const createdAt = new Date()
  const fit = (maxLength: number, maxScopes: number): McpAuditRecord => {
    const text = (value: unknown) => cleanActivityText(value, maxLength)
    const { change } = input
    return {
      id,
      createdAt,
      correlationId: text(input.correlationId) ?? '',
      principalType: input.principalType,
      principalId: text(input.principalId) ?? '',
      organizationId: text(input.organizationId),
      connectionId: text(input.connectionId),
      toolName: text(input.toolName) ?? '',
      requiredScopes: input.requiredScopes.slice(0, maxScopes).map((scope) => text(scope) ?? ''),
      granted: input.granted,
      denialReason: text(input.denialReason),
      inputHash: text(input.inputHash),
      responseClass: input.responseClass,
      change: change && {
        oauthClientId: text(change.oauthClientId),
        queueName: text(change.queueName),
        targetId: text(change.targetId),
        organizationId: text(change.organizationId),
      },
    }
  }
  const record = fit(200, 20)
  return Buffer.byteLength(JSON.stringify(record)) <= MAX_ENTRY_BYTES ? record : fit(40, 8)
}

export function writeMcpAuditEventNonBlocking(input: McpAuditEventInput): void {
  if (input.responseClass === 'policy_denied') {
    recordMcpTelemetry({
      signal: 'policy_denied',
      toolName: input.toolName,
      principalId: input.principalId,
      principalType: input.principalType,
      userId: input.userId,
      organizationId: input.organizationId,
      denialReason: input.denialReason,
      correlationId: input.correlationId,
    })
  } else if (input.responseClass === 'rate_limited') {
    recordMcpTelemetry({
      signal: 'rate_limited_tool',
      toolName: input.toolName,
      principalId: input.principalId,
      principalType: input.principalType,
      userId: input.userId,
      organizationId: input.organizationId,
      correlationId: input.correlationId,
    })
  }

  const record = toRecord(input)
  const event = { record, userId: input.userId, context: mcpAnalyticsContext.getStore() }
  const owner = record.organizationId ?? record.change?.organizationId ?? record.principalId
  if (auditEvents.add(event, owner, !record.change || !record.granted)) return

  droppedAuditEvents += 1
  reportUnwritten('audit_dropped', event)
  if (droppedAuditEvents === 1 || droppedAuditEvents % AUDIT_DROP_LOG_INTERVAL === 0) {
    console.warn(
      `[mcp-audit] dropping audit events due to backpressure (dropped=${droppedAuditEvents}, waiting=${auditEvents.size})`
    )
  }
}

function stableStringify(value: unknown, depth = 0): string {
  if (depth > 32) {
    return '"[truncated]"'
  }

  if (value == null || typeof value !== 'object') {
    return JSON.stringify(value)
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item, depth + 1)).join(',')}]`
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key], depth + 1)}`)
    .join(',')}}`
}

export function hashMcpToolInput(args: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(args)).digest('hex')
}
