import { buildWwwAuthenticateChallenge } from '@durabull/mcp/auth'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { READ_ONLY_ROLE_BODY } from '../../middleware/read-only-guard'
import {
  describeMcpChange,
  hashMcpToolInput,
  writeMcpAuditEventNonBlocking,
} from '../audit/mcp-audit'
import { getMcpAuthConfig } from '../auth/mcp-auth-config'
import type { McpSession } from '../auth/mcp-session-middleware'
import { resolveConnectionForPrincipal } from '../connections/resolve-connection'
import {
  isMcpResourcesReadMethod,
  isMcpToolsCallMethod,
  parseMcpJsonRpcPayloadId,
  parseMcpPolicyOperation,
} from '../json-rpc-tool-call'
import { evaluateMcpBillingPolicy } from './mcp-billing-guard'
import { evaluateMcpToolPolicy, READ_ONLY_ROLE_DENIAL } from './policy-engine'
import { resolveMcpPrincipal } from './principal-resolver'
import type { McpPolicyDecision, McpPrincipal } from './types'

function buildCorrelationId(): string {
  return crypto.randomUUID()
}

function jsonRpcErrorResponse(
  c: Context,
  status: 400 | 403,
  code: number,
  message: string,
  id: string | number | null,
  data?: Record<string, unknown>
) {
  return c.json(
    {
      jsonrpc: '2.0',
      error: {
        code,
        message,
        ...(data ? { data } : {}),
      },
      id,
    },
    status
  )
}

async function readMcpRequestBody(c: Context): Promise<unknown> {
  const cached = c.get('mcpRequestJsonBody')
  if (cached !== undefined) {
    return cached
  }

  const body = await c.req.raw
    .clone()
    .json()
    .catch(() => null)
  c.set('mcpRequestJsonBody', body)
  return body
}

function policyDenialErrorData(decision: McpPolicyDecision): Record<string, unknown> {
  if (decision.denialReason?.startsWith('missing_scopes')) {
    return {
      code: 'insufficient_scope',
      requiredScopes: decision.requiredScopes,
    }
  }
  if (decision.denialReason === READ_ONLY_ROLE_DENIAL) {
    return { code: READ_ONLY_ROLE_BODY.code, message: READ_ONLY_ROLE_BODY.message }
  }
  return { code: 'policy_denied' }
}

export function createMcpPolicyMiddleware(appBaseUrl?: string) {
  return createMiddleware(async (c, next) => {
    if (c.req.method !== 'POST') {
      return next()
    }

    const body = await readMcpRequestBody(c)
    if (Array.isArray(body)) {
      return jsonRpcErrorResponse(
        c,
        400,
        -32_600,
        'Invalid Request: Batch MCP requests are not supported on this endpoint.',
        null
      )
    }

    const payloadId = parseMcpJsonRpcPayloadId(body)
    const operation = parseMcpPolicyOperation(body)
    if (isMcpToolsCallMethod(body) && !operation) {
      return jsonRpcErrorResponse(
        c,
        400,
        -32_600,
        'Invalid Request: tools/call requires a valid params.name and arguments object.',
        payloadId
      )
    }
    if (isMcpResourcesReadMethod(body) && !operation) {
      // Unknown or malformed resource URIs never reach the MCP server: fail closed here so a
      // typo cannot probe for unregistered resources.
      return jsonRpcErrorResponse(
        c,
        400,
        -32_602,
        'Invalid params: unknown resource URI. Read durabull://server for the resource catalog.',
        payloadId
      )
    }
    if (!operation) {
      return next()
    }

    const toolCall = {
      toolName: operation.name,
      arguments: operation.arguments,
      connectionId: operation.connectionId,
      ...(operation.kind === 'resource' ? { requiredScopes: operation.requiredScopes } : {}),
    }

    const session = c.get('mcpSession')
    const principal = c.get('mcpPrincipal') ?? (await resolveMcpPrincipal(session))
    const correlationId = c.req.header('x-request-id') ?? buildCorrelationId()
    const inputHash = hashMcpToolInput(toolCall.arguments)

    if (!principal) {
      writeMcpAuditEventNonBlocking({
        correlationId,
        principalType: 'service_account',
        principalId: session.clientId,
        organizationId: null,
        connectionId: toolCall.connectionId,
        toolName: toolCall.toolName,
        requiredScopes: [],
        granted: false,
        denialReason: 'principal_resolution_failed',
        inputHash,
        responseClass: 'policy_denied',
      })

      return jsonRpcErrorResponse(
        c,
        403,
        -32_003,
        'Forbidden: MCP principal resolution failed for this token.',
        payloadId
      )
    }

    const decision = await evaluateMcpToolPolicy({
      correlationId,
      principal,
      session,
      call: toolCall,
    })

    if (!decision.granted) {
      if (appBaseUrl && decision.denialReason?.startsWith('missing_scopes')) {
        c.header(
          'WWW-Authenticate',
          buildWwwAuthenticateChallenge({
            resourceMetadataUrl: getMcpAuthConfig(appBaseUrl).resourceMetadataUrl,
            error: 'insufficient_scope',
            errorDescription: 'Reconnect Durabull with the required scopes for this operation.',
            scope: [...new Set(['mcp:discover', ...decision.requiredScopes])].join(' '),
          })
        )
      }
      writeMcpAuditEventNonBlocking({
        correlationId: decision.correlationId,
        principalType: decision.principalType,
        principalId: decision.principalId,
        userId: principal.type === 'delegated_user' ? principal.userId : null,
        organizationId: decision.organizationId,
        connectionId: decision.connectionId,
        toolName: decision.toolName,
        requiredScopes: decision.requiredScopes,
        granted: false,
        denialReason: decision.denialReason,
        inputHash,
        responseClass: 'policy_denied',
        change: describeMcpChange(toolCall.toolName, toolCall.arguments, {
          clientId: session.clientId,
          organizationId: null,
        }),
      })

      return jsonRpcErrorResponse(
        c,
        403,
        -32_003,
        'Forbidden: MCP policy denied this tool call.',
        payloadId,
        policyDenialErrorData(decision)
      )
    }

    if (toolCall.connectionId) {
      const principalForConnection =
        principal.type === 'delegated_user'
          ? {
              type: 'delegated_user' as const,
              principalId: principal.principalId,
              userId: principal.userId,
            }
          : {
              type: 'service_account' as const,
              principalId: principal.principalId,
              organizationId: principal.organizationId,
            }
      const resolvedConnection = await resolveConnectionForPrincipal(
        principalForConnection,
        toolCall.connectionId,
        { skipDelegatedAccessCheck: principal.type === 'delegated_user' }
      )
      if (resolvedConnection) {
        c.set('mcpResolvedConnection', resolvedConnection)
      }
    }

    // Plan entitlements narrow (never widen) what scope policy allowed.
    const billing = await evaluateMcpBillingPolicy({
      principal,
      operationName: toolCall.toolName,
      connectionId: toolCall.connectionId,
      connectionOrganizationId: c.get('mcpResolvedConnection')?.organizationId ?? null,
    })
    if (!billing.allowed) {
      writeMcpAuditEventNonBlocking({
        correlationId: decision.correlationId,
        principalType: decision.principalType,
        principalId: decision.principalId,
        userId: principal.type === 'delegated_user' ? principal.userId : null,
        organizationId:
          decision.organizationId ?? c.get('mcpResolvedConnection')?.organizationId ?? null,
        connectionId: decision.connectionId,
        toolName: decision.toolName,
        requiredScopes: decision.requiredScopes,
        granted: false,
        denialReason: billing.denialReason,
        inputHash,
        responseClass: 'policy_denied',
        change: describeMcpChange(toolCall.toolName, toolCall.arguments, {
          clientId: session.clientId,
          organizationId: c.get('mcpResolvedConnection')?.organizationId ?? null,
        }),
      })
      return jsonRpcErrorResponse(
        c,
        403,
        -32_003,
        'Forbidden: this organization’s plan does not allow this operation.',
        payloadId,
        billing.data
      )
    }

    c.set('mcpPrincipal', principal)
    c.set('mcpPolicyDecision', decision)
    c.set('mcpToolInputHash', inputHash)
    c.set('mcpGrantedScopes', decision.effectiveScopes)
    return next()
  })
}

declare module 'hono' {
  interface ContextVariableMap {
    mcpRequestJsonBody: unknown
    mcpPrincipal: McpPrincipal
    mcpPolicyDecision: McpPolicyDecision
    mcpSession: McpSession
    mcpResolvedConnection?: import('@durabull/mcp').McpResolvedConnection
    mcpGrantedScopes?: readonly string[]
    mcpToolInputHash?: string
  }
}
