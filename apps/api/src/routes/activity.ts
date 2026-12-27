import { type ActivityEntry, type ActivityFilter, activityRepository } from '@durabull/dal'
import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_CATEGORY_KEYS,
  activityLabel,
  FREQUENT_ENTRIES_PER_HOUR,
  MCP_TOOL_ACTIONS,
  ROUTINE_ENTRIES_PER_HOUR,
} from '../activity/catalog'
import { csvRow, describeDetail } from '../activity/csv'
import { describeActivity } from '../activity/middleware'
import { activityCutoff, getActivityRetentionDays } from '../activity/retention'
import { requireFeature } from '../billing/entitlements'
import { isAuthlessMode } from '../lib/authless'
import { requireOrganization } from '../middleware/auth'
import { requireOrgAdmin } from '../middleware/org-role'

const PAGE_SIZE = 50
const EXPORT_PAGE_SIZE = 500
export const MAX_EXPORT_ENTRIES = 10_000

const SOURCE_LABELS: Record<ActivityEntry['source'], string> = {
  app: 'App',
  mcp: 'MCP',
  service_account: 'Service account',
  slack: 'Slack',
  system: 'Durabull',
}

/** No name in the log has control characters, and PostgreSQL refuses a NUL. */
const searchText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^\P{Cc}*$/u, 'Control characters are not allowed')

const filterSchema = z.object({
  person: searchText(100).optional(),
  target: searchText(200).optional(),
  category: z.enum(ACTIVITY_CATEGORY_KEYS).optional(),
  source: z.enum(['app', 'mcp', 'service_account', 'slack', 'system']).optional(),
  // Instants, so the browser decides where the person's day begins.
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
})

function toFilter(query: z.infer<typeof filterSchema>): ActivityFilter {
  const cutoff = activityCutoff()
  const from = query.from ? new Date(query.from) : cutoff
  const prefixes: readonly string[] | undefined =
    query.category && ACTIVITY_CATEGORIES[query.category].prefixes
  return {
    // MCP entries have no expiry of their own, so the window is applied when reading.
    since: from > cutoff ? from : cutoff,
    until: query.to ? new Date(query.to) : undefined,
    person: query.person || undefined,
    target: query.target || undefined,
    source: query.source,
    category: prefixes && {
      prefixes,
      mcpTools: Object.keys(MCP_TOOL_ACTIONS).filter((tool) =>
        prefixes.some((prefix) => MCP_TOOL_ACTIONS[tool]?.startsWith(prefix))
      ),
    },
  }
}

function serialize(entry: ActivityEntry) {
  const isMcp = entry.source === 'mcp' || entry.source === 'service_account'
  const action = (isMcp && MCP_TOOL_ACTIONS[entry.action]) || entry.action
  return {
    ...entry,
    createdAt: entry.createdAt.toISOString(),
    action,
    label: activityLabel(action, entry.outcome),
    sourceLabel: SOURCE_LABELS[entry.source],
  }
}

/** With one local user nothing is recorded, so there is nothing to show either. */
const requireAccounts = createMiddleware(async (c, next) => {
  if (isAuthlessMode()) return c.json({ error: 'Not found' }, 404)
  return next()
})

const requireActivityLog = createMiddleware(async (c, next) => {
  await requireFeature(c.get('organizationId')!, 'activity.audit_log')
  return next()
})

const app = new Hono()
  .use('*', requireAccounts)
  .use('*', requireOrganization)
  .use(
    '*',
    requireOrgAdmin(
      'Only organization owners and admins can see the activity log. Ask one of them.'
    )
  )
  .use('*', requireActivityLog)

  .get(
    '/',
    zValidator('query', filterSchema.extend({ cursor: z.string().uuid().optional() })),
    async (c) => {
      const { cursor, ...query } = c.req.valid('query')
      const entries = await activityRepository.list(
        c.get('organizationId')!,
        { ...toFilter(query), before: cursor },
        PAGE_SIZE + 1
      )
      const page = entries.slice(0, PAGE_SIZE)
      return c.json({
        entries: page.map(serialize),
        nextCursor: entries.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
        retentionDays: getActivityRetentionDays(),
        routineEntriesPerHour: ROUTINE_ENTRIES_PER_HOUR,
        frequentEntriesPerHour: FREQUENT_ENTRIES_PER_HOUR,
        maxExportEntries: MAX_EXPORT_ENTRIES,
      })
    }
  )

  .get('/export', zValidator('query', filterSchema), (c) => {
    const organizationId = c.get('organizationId')!
    const filter = toFilter(c.req.valid('query'))
    describeActivity(c, { action: 'activity.exported' })

    const encoder = new TextEncoder()
    let before: string | undefined
    let written = 0
    // Read page by page as the file is sent, so its size never sits in memory.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            // Marks the file as UTF-8 for Excel.
            `\uFEFF${csvRow([
              'Time (UTC)',
              'Who',
              'Who ID',
              'Through',
              'AI client',
              'Action',
              'Result',
              'Connection',
              'Queue',
              'Item',
              'Item ID',
              'Count',
              'Details',
            ])}`
          )
        )
      },
      async pull(controller) {
        const wanted = Math.min(EXPORT_PAGE_SIZE, MAX_EXPORT_ENTRIES - written)
        const entries = await activityRepository.list(
          organizationId,
          { ...filter, before },
          wanted + 1
        )
        const page = entries.slice(0, wanted).map(serialize)
        written += page.length
        before = page.at(-1)?.id
        const hasMore = entries.length > wanted
        let text = page
          .map((entry) =>
            csvRow([
              entry.createdAt,
              entry.actorName,
              entry.actorId,
              entry.sourceLabel,
              entry.clientName,
              entry.label,
              entry.outcome,
              entry.connectionName ?? entry.connectionId,
              entry.queueName,
              entry.targetName,
              entry.targetId,
              entry.count,
              describeDetail(entry.detail),
            ])
          )
          .join('')
        const stopped = hasMore && written >= MAX_EXPORT_ENTRIES
        if (stopped) {
          text += csvRow([
            `This file stops at ${MAX_EXPORT_ENTRIES} entries. Export an earlier period for the rest.`,
          ])
        }
        if (text) controller.enqueue(encoder.encode(text))
        if (!hasMore || stopped) controller.close()
      },
    })
    return c.body(body, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="durabull-activity-${new Date().toISOString().slice(0, 10)}.csv"`,
      'Cache-Control': 'no-store',
    })
  })

export default app
