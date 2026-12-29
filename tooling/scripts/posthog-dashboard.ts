/** Creates or updates one PostHog dashboard from a definition, in Durabull's project and no other. */

const POSTHOG_API = 'https://us.posthog.com/api'

export interface InsightDefinition {
  name: string
  description: string
  query: { kind: 'InsightVizNode' | 'DataVisualizationNode'; source: Record<string, unknown> }
}

export interface DashboardDefinition {
  name: string
  description: string
  insights: InsightDefinition[]
}

interface Project {
  id: number
  name: string
  api_token: string
}

interface SyncOptions {
  personalApiKey: string
  /** The public token with which Durabull sends its events. It decides which project this is. */
  projectToken: string
  /** Needed only for a key that is limited to one project, because it may not list projects. */
  projectId?: string
  /** Look for the project and run every query, but change nothing. */
  checkOnly?: boolean
  log?: (line: string) => void
}

export async function syncDashboard(
  definition: DashboardDefinition,
  { personalApiKey, projectToken, projectId, checkOnly, log = console.log }: SyncOptions
): Promise<{ url: string | null }> {
  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${POSTHOG_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${personalApiKey}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`${method} ${path} failed with ${response.status}: ${text.slice(0, 500)}`)
    }
    return JSON.parse(text) as T
  }

  // A personal key reaches every organization its owner is in. Nothing is written, and no query is
  // run, unless the project is the one that Durabull itself reports to.
  const candidates = projectId
    ? [await request<Project>('GET', `/projects/${encodeURIComponent(projectId)}/`)]
    : (await request<{ results: Project[] }>('GET', '/projects/?limit=200')).results
  const project = projectToken && candidates.find(({ api_token }) => api_token === projectToken)
  if (!project) {
    throw new Error(
      `This key does not reach the PostHog project that Durabull reports to. Nothing was changed. It reaches: ${
        candidates.map(({ name }) => name).join(', ') || 'no project'
      }`
    )
  }
  log(`Project: ${project.name} (${project.id})`)
  const inProject = (path: string) => `/projects/${project.id}${path}`

  // All of them before the first change, so that a query PostHog refuses leaves nothing half done.
  for (const { name, query } of definition.insights) {
    const { error } = await request<{ error?: string | null }>('POST', inProject('/query/'), {
      query: query.source,
    })
    if (error) throw new Error(`"${name}" cannot be computed: ${error}`)
    log(`Works: ${name}`)
  }
  if (checkOnly) return { url: null }

  const { name, description } = definition
  const dashboards = await request<{ results: { id: number; name: string; deleted?: boolean }[] }>(
    'GET',
    inProject(`/dashboards/?limit=200&search=${encodeURIComponent(name)}`)
  )
  const found = dashboards.results.find((entry) => entry.name === name && !entry.deleted)
  const { id } = found
    ? await request<{ id: number }>('PATCH', inProject(`/dashboards/${found.id}/`), { description })
    : await request<{ id: number }>('POST', inProject('/dashboards/'), {
        name,
        description,
        pinned: true,
      })
  const { tiles } = await request<{
    tiles: { insight?: { id: number; name: string | null } | null }[]
  }>('GET', inProject(`/dashboards/${id}/`))

  for (const insight of definition.insights) {
    const existing = tiles.find((tile) => tile.insight?.name === insight.name)?.insight
    if (existing) await request('PATCH', inProject(`/insights/${existing.id}/`), insight)
    else
      await request('POST', inProject('/insights/'), { ...insight, saved: true, dashboards: [id] })
    log(`${existing ? 'Updated' : 'Added'}: ${insight.name}`)
  }
  return { url: `https://us.posthog.com/project/${project.id}/dashboard/${id}` }
}
