import { serviceAccountRepository } from '@durabull/dal'
import { env } from '@durabull/env'
import {
  getCanonicalMcpResourceUri,
  isMcpWriteScope,
  MCP_ALL_SCOPES,
  MCP_SCOPE_DISCOVER,
  normalizeResourceUri,
} from '@durabull/mcp/auth'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { describeActivity } from '../activity/middleware'
import {
  assertCapacity,
  rebalanceCapacity,
  requireFeature,
  suspendedResourceIds,
} from '../billing/entitlements'
import { requireOrganization } from '../middleware/auth'
import { requireOrgAdmin } from '../middleware/org-role'

const EXPIRY_DAYS = [30, 90, 365] as const

const createSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  scopes: z.array(z.enum(MCP_ALL_SCOPES)).min(1).max(MCP_ALL_SCOPES.length),
  expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365)]).default(90),
})

const rotateSchema = z.object({
  expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365)]).default(90),
})

function mcpResource(): string {
  return normalizeResourceUri(getCanonicalMcpResourceUri(env.APP_BASE_URL))
}

function expiresAt(days: (typeof EXPIRY_DAYS)[number]): Date {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000)
}

const adminOnly = requireOrgAdmin(
  'Only organization owners and admins can manage service accounts.'
)

/**
 * Self-service MCP service accounts: persistent, org-scoped automation
 * identities. Scope bindings never exceed what the owner selects, write scopes
 * stay opt-in (ADR-0001), and the plan limits how many accounts are enabled.
 */
const app = new Hono()
  .use('*', requireOrganization)
  .get('/', async (c) => {
    const organizationId = c.get('organizationId')!
    const accounts = await serviceAccountRepository.list(organizationId)
    const suspended = await suspendedResourceIds(organizationId, 'service_account')
    return c.json({
      serviceAccounts: accounts.map((account) => ({
        id: account.id,
        name: account.name,
        description: account.description,
        disabled: account.disabled,
        suspended: suspended.has(account.id),
        scopes: account.scopes,
        tokenLastFour: account.tokenLastFour,
        tokenExpiresAt: account.tokenExpiresAt?.toISOString() ?? null,
        createdAt: account.createdAt.toISOString(),
      })),
      availableScopes: [...MCP_ALL_SCOPES],
    })
  })

  .post('/', adminOnly, zValidator('json', createSchema), async (c) => {
    const organizationId = c.get('organizationId')!
    const user = c.get('user')!
    const body = c.req.valid('json')

    await requireFeature(organizationId, 'automation.service_accounts')
    // Write scopes remain opt-in per ADR-0001 and need the plan's MCP writes.
    if (body.scopes.some(isMcpWriteScope)) await requireFeature(organizationId, 'mcp.write')
    await assertCapacity(organizationId, 'service_accounts.enabled')

    const scopes = [...new Set([MCP_SCOPE_DISCOVER, ...body.scopes])]
    // The capacity trigger's rejection is mapped to 409 by the app error handler.
    const created = await serviceAccountRepository.create({
      organizationId,
      name: body.name,
      description: body.description ?? null,
      scopes,
      resource: mcpResource(),
      expiresAt: expiresAt(body.expiresInDays),
      createdByUserId: user.id,
    })
    describeActivity(c, { targetId: created.id, targetName: body.name })
    // The token is shown exactly once. Like every OAuth access token it is
    // stored for bearer lookup; the secret record keeps a scrypt hash and the
    // last four characters for display and audit.
    return c.json({ id: created.id, token: created.token, scopes }, 201)
  })

  .post('/:id/rotate', adminOnly, zValidator('json', rotateSchema), async (c) => {
    const organizationId = c.get('organizationId')!
    const user = c.get('user')!
    await requireFeature(organizationId, 'automation.service_accounts')
    const { id } = c.req.param()
    const existing = await serviceAccountRepository.findInOrganization(organizationId, id)
    describeActivity(c, { targetName: existing?.name })
    const result = await serviceAccountRepository.rotateToken({
      organizationId,
      id,
      resource: mcpResource(),
      expiresAt: expiresAt(c.req.valid('json').expiresInDays),
      createdByUserId: user.id,
    })
    if (!result) return c.json({ error: 'Service account not found' }, 404)
    return c.json({ token: result.token })
  })

  .patch('/:id', adminOnly, zValidator('json', z.object({ disabled: z.boolean() })), async (c) => {
    const organizationId = c.get('organizationId')!
    const { id } = c.req.param()
    const { disabled } = c.req.valid('json')
    const existing = await serviceAccountRepository.findInOrganization(organizationId, id)
    if (!existing) return c.json({ error: 'Service account not found' }, 404)
    describeActivity(c, {
      targetName: existing.name,
      detail: {
        from: existing.disabled ? 'disabled' : 'enabled',
        to: disabled ? 'disabled' : 'enabled',
      },
    })
    if (!disabled && existing.disabled) {
      await requireFeature(organizationId, 'automation.service_accounts')
      await assertCapacity(organizationId, 'service_accounts.enabled')
    }
    await serviceAccountRepository.setDisabled(organizationId, id, disabled)
    if (disabled && !existing.disabled) await rebalanceCapacity(organizationId)
    return c.json({ id, disabled })
  })

  .delete('/:id', adminOnly, async (c) => {
    const organizationId = c.get('organizationId')!
    const id = c.req.param('id')
    const existing = await serviceAccountRepository.findInOrganization(organizationId, id)
    describeActivity(c, { targetName: existing?.name })
    const deleted = await serviceAccountRepository.delete(organizationId, id)
    if (!deleted) return c.json({ error: 'Service account not found' }, 404)
    await rebalanceCapacity(organizationId)
    return c.json({ success: true })
  })

export default app
