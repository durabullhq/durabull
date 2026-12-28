import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac } from 'node:crypto'
import { tryGetServerAnalyticsOptions } from '@durabull/analytics/server'
import type { McpAnalyticsIdentity } from './mcp-analytics'

export interface McpAnalyticsContext {
  properties: Record<string, unknown>
  identity: () => McpAnalyticsIdentity | null
  clientId: () => string | undefined
  clientName?: () => string | undefined
  connectionId?: () => string | undefined
  toolOutcome?: 'success' | 'tool_error'
  redactionCount?: number
  sdkToolCallCaptured?: boolean
  /** Visitors of the demo are not customers, so nothing they do is counted. */
  excluded?: true
}

export const mcpAnalyticsContext = new AsyncLocalStorage<McpAnalyticsContext | undefined>()

export const EXCLUDED_FROM_ANALYTICS: McpAnalyticsContext = {
  properties: {},
  identity: () => null,
  clientId: () => undefined,
  excluded: true,
}

/**
 * Replaces the lookups by their results, so that the context no longer leads to the request. The
 * runtime decides how long a context lives: Bun 1.3 kept every one, and with it the request and
 * its MCP server, about 1 MB per call.
 */
export function detachMcpAnalyticsContext(context: McpAnalyticsContext): void {
  const identity = context.identity()
  const clientId = context.clientId()
  const clientName = context.clientName?.()
  const connectionId = context.connectionId?.()
  context.identity = () => identity
  context.clientId = () => clientId
  context.clientName = () => clientName
  context.connectionId = () => connectionId
}

export function mcpAnalyticsKey(kind: string, value: string | undefined): string | undefined {
  const secret = tryGetServerAnalyticsOptions()?.hmacSecret
  return value && secret
    ? createHmac('sha256', secret).update(`mcp:${kind}:${value}`).digest('hex')
    : undefined
}

/** Only emit a fixed family label; arbitrary client names and user agents can contain PII. */
export function mcpClientFamily(value: unknown): string {
  if (typeof value !== 'string') return 'unknown'
  if (/codex/i.test(value)) return 'codex'
  if (/chatgpt|openai/i.test(value)) return 'chatgpt'
  if (/claude/i.test(value)) return 'claude'
  if (/cursor/i.test(value)) return 'cursor'
  if (/visual studio code|vscode|copilot/i.test(value)) return 'vscode'
  if (/inspector/i.test(value)) return 'mcp_inspector'
  return 'other'
}

export function mcpClientVersion(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^[a-zA-Z0-9._+-]{1,64}$/.test(value) &&
    mcpClientMetadata(value) === value
    ? value
    : undefined
}

/** Header/client metadata is diagnostic text, never credentials or arbitrary payload content. */
export function mcpClientMetadata(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  if (/[@\r\n]|https?:|bearer|password|secret|token|api[_-]?key|sk-|ph[a-z]_|eyJ/i.test(value))
    return undefined
  return value.replace(/[^a-zA-Z0-9 ._\-/();:+]/g, '').slice(0, 128) || undefined
}
