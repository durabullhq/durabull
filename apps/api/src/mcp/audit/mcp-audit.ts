import { createHash } from 'node:crypto'

import { mcpPolicyRepository } from '@durabull/dal'
import { MCP_TOOL_ACTIONS } from '../../activity/catalog'
import { cleanActivityText, errorCode, noteLostActivity } from '../../activity/recorder'
import { trackBackgroundTask } from '../../lib/background-tasks'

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

function noteLostChange(input: McpAuditEventInput): void {
  const organizationId = input.organizationId ?? input.change?.organizationId
  if (input.change && organizationId) noteLostActivity(organizationId)
}

// Of the 10 connections in the pool, so a stuck table does not hold up everything else.
const MAX_AUDIT_IN_FLIGHT = 2
const MAX_AUDIT_QUEUE_DEPTH = 1024
const AUDIT_DROP_LOG_INTERVAL = 100
let auditInFlight = 0
let droppedAuditEvents = 0
const pendingAuditEvents: McpAuditEventInput[] = []
const auditAnalyticsContexts = new WeakMap<McpAuditEventInput, McpAnalyticsContext>()

function dispatchAuditEvent(input: McpAuditEventInput): void {
  mcpAnalyticsContext.run(auditAnalyticsContexts.get(input), () =>
    dispatchAuditEventInContext(input)
  )
}

function dispatchAuditEventInContext(input: McpAuditEventInput): void {
  auditInFlight += 1
  // Tracked, so a normal shutdown waits for it. The next one starts before this one counts as
  // done, so the wait covers the queue too.
  void trackBackgroundTask(async () => {
    try {
      await mcpPolicyRepository.createAuditEvent(input)
    } catch (error) {
      noteLostChange(input)
      // The message would quote the row's values.
      console.error('[mcp-audit] failed to write audit event:', errorCode(error) ?? 'unknown error')
      recordMcpTelemetry({
        signal: 'audit_write_failed',
        toolName: input.toolName,
        principalId: input.principalId,
        principalType: input.principalType,
        userId: input.userId,
        organizationId: input.organizationId,
        correlationId: input.correlationId,
      })
    } finally {
      auditInFlight -= 1
      flushPendingAuditEvents()
    }
  })
}

function flushPendingAuditEvents(): void {
  while (auditInFlight < MAX_AUDIT_IN_FLIGHT && pendingAuditEvents.length > 0) {
    const next = pendingAuditEvents.shift()
    if (!next) break
    dispatchAuditEvent(next)
  }
}

export function writeMcpAuditEventNonBlocking(input: McpAuditEventInput): void {
  const context = mcpAnalyticsContext.getStore()
  if (context) auditAnalyticsContexts.set(input, context)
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

  if (auditInFlight < MAX_AUDIT_IN_FLIGHT && pendingAuditEvents.length === 0) {
    dispatchAuditEvent(input)
    return
  }

  if (pendingAuditEvents.length >= MAX_AUDIT_QUEUE_DEPTH) {
    droppedAuditEvents += 1
    noteLostChange(input)
    recordMcpTelemetry({
      signal: 'audit_dropped',
      toolName: input.toolName,
      principalId: input.principalId,
      principalType: input.principalType,
      userId: input.userId,
      organizationId: input.organizationId,
      correlationId: input.correlationId,
    })
    if (droppedAuditEvents === 1 || droppedAuditEvents % AUDIT_DROP_LOG_INTERVAL === 0) {
      console.warn(
        `[mcp-audit] dropping audit events due to backpressure (dropped=${droppedAuditEvents}, inFlight=${auditInFlight}, queued=${pendingAuditEvents.length})`
      )
    }
    return
  }

  pendingAuditEvents.push(input)
  flushPendingAuditEvents()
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
