import { canOperateRole, mcpPolicyRepository } from '@durabull/dal'
import { getMcpToolRequiredScopes, MCP_APP_URI, MCP_WRITE_TOOL_NAMES } from '@durabull/mcp'

import type { McpSession } from '../auth/mcp-session-middleware'
import type { McpPolicyDecision, McpPrincipal, McpToolCallRequest } from './types'

const WRITE_TOOLS = new Set(MCP_WRITE_TOOL_NAMES)

function parseScopes(scopeString: string): string[] {
  return scopeString
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean)
}

function missingScopes(grantedScopes: string[], requiredScopes: readonly string[]): string[] {
  const grantedSet = new Set(grantedScopes)
  return requiredScopes.filter((scope) => !grantedSet.has(scope))
}

/** Required scopes for an operation: explicit for resources, catalog-driven for tools. */
function getRequiredScopes(call: McpToolCallRequest): readonly string[] | null {
  if (call.requiredScopes) return call.requiredScopes
  return getMcpToolRequiredScopes(call.toolName)
}

type PolicyBinding = Awaited<ReturnType<typeof mcpPolicyRepository.listPolicyBindings>>[number]

function bindingCovers(
  binding: PolicyBinding,
  scope: string,
  toolName: string,
  organizationId: string
): boolean {
  return (
    binding.scope === scope &&
    (binding.toolName === null || binding.toolName === toolName) &&
    (binding.organizationId === null || binding.organizationId === organizationId)
  )
}

function deny(
  base: Omit<McpPolicyDecision, 'granted' | 'denialReason' | 'effectiveScopes'>,
  denialReason: string
): McpPolicyDecision {
  return { ...base, effectiveScopes: [], granted: false, denialReason }
}

/** The user's organization role may read but not change anything, whatever the token allows. */
export const READ_ONLY_ROLE_DENIAL = 'read_only_role'

export async function evaluateMcpToolPolicy(input: {
  correlationId: string
  principal: McpPrincipal
  session: McpSession
  call: McpToolCallRequest
}): Promise<McpPolicyDecision> {
  const base = {
    correlationId: input.correlationId,
    principalType: input.principal.type,
    principalId: input.principal.principalId,
    organizationId: input.principal.organizationId,
    connectionId: input.call.connectionId,
    toolName: input.call.toolName,
    requiredScopes: [] as string[],
  }

  const requiredScopes = getRequiredScopes(input.call)
  if (!requiredScopes) {
    return deny(base, 'policy_configuration_missing')
  }
  base.requiredScopes = [...requiredScopes]

  const grantedScopes = parseScopes(input.session.scopes)
  const missing = missingScopes(grantedScopes, requiredScopes)
  if (missing.length > 0) {
    return deny(base, `missing_scopes:${missing.join(',')}`)
  }

  // The exact app shell and render_ui launcher contain no tenant data. Like tools/list, they require
  // an authenticated principal and discovery scope, but no access to tenant data.
  // All data loaded by the shell still passes the normal per-tool policy below.
  if (
    (input.call.toolName === 'render_ui' ||
      (input.call.toolName === 'resource:queue_explorer' &&
        input.call.arguments.uri === MCP_APP_URI)) &&
    !input.call.connectionId &&
    grantedScopes.includes('mcp:discover')
  ) {
    return { ...base, effectiveScopes: ['mcp:discover'], granted: true, denialReason: null }
  }

  if (input.principal.type === 'delegated_user') {
    if (input.call.connectionId) {
      const role = await mcpPolicyRepository.findDelegatedUserConnectionRole(
        input.principal.userId,
        input.call.connectionId
      )
      if (role === null) {
        return deny({ ...base, organizationId: null }, 'connection_out_of_scope')
      }
      // Read on every call, so a role change also applies to tokens already issued.
      // Every write tool names a connection; without one it has nothing to act on.
      if (WRITE_TOOLS.has(input.call.toolName) && !canOperateRole(role)) {
        return deny(base, READ_ONLY_ROLE_DENIAL)
      }
    }

    return {
      ...base,
      effectiveScopes: grantedScopes,
      granted: true,
      denialReason: null,
    }
  }

  const organizationId = input.principal.organizationId
  const policyBindings = await mcpPolicyRepository.listPolicyBindings(
    'service_account',
    input.principal.serviceAccountId
  )
  const hasPolicyBinding = requiredScopes.every((scope) =>
    policyBindings.some((binding) =>
      bindingCovers(binding, scope, input.call.toolName, organizationId)
    )
  )
  if (!hasPolicyBinding) {
    return deny(base, 'service_account_policy_denied')
  }

  if (input.call.connectionId) {
    const belongsToOrg = await mcpPolicyRepository.doesConnectionBelongToOrganization(
      input.call.connectionId,
      organizationId
    )
    if (!belongsToOrg) {
      return deny(base, 'connection_out_of_scope')
    }
  }

  // A service account may exercise optional scopes only when both the token and a binding for
  // this operation carry them.
  const effectiveScopes = grantedScopes.filter((scope) =>
    policyBindings.some((binding) =>
      bindingCovers(binding, scope, input.call.toolName, organizationId)
    )
  )

  return {
    ...base,
    effectiveScopes,
    granted: true,
    denialReason: null,
  }
}
