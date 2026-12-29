import { useInfiniteQuery, useMutation } from '@tanstack/react-query'
import { api, handleRes, type InferResponseType } from '@/lib/api'
import { useActiveOrganization } from './use-organization'

type ActivityEndpoint = (typeof api)['activity']['$get']
type ActivityQuery = Parameters<ActivityEndpoint>[0]['query']
export type ActivityResponse = InferResponseType<ActivityEndpoint, 200>
export type ActivityEntry = ActivityResponse['entries'][number]

export interface ActivityFilters {
  person: string
  target: string
  category: string
  source: string
  /** Calendar days as `YYYY-MM-DD`, in the person's own time zone. Both are included. */
  from: string
  to: string
}

export const NO_ACTIVITY_FILTERS: ActivityFilters = {
  person: '',
  target: '',
  category: '',
  source: '',
  from: '',
  to: '',
}

/** The moment a local day begins, or undefined for a day that is still being typed. */
function startOfDay(day: string, offset = 0): string | undefined {
  const [year, month, date] = day.split('-').map(Number)
  if (!year || year < 1000 || !month || !date) return undefined
  // Counted in calendar days, because a day has 23 or 25 hours when the clocks change.
  return new Date(year, month - 1, date + offset).toISOString()
}

export function toActivityQuery(filters: ActivityFilters): ActivityQuery {
  return {
    person: filters.person.trim() || undefined,
    target: filters.target.trim() || undefined,
    category: (filters.category || undefined) as ActivityQuery['category'],
    source: (filters.source || undefined) as ActivityQuery['source'],
    from: startOfDay(filters.from),
    to: startOfDay(filters.to, 1),
  }
}

export function useActivity(filters: ActivityFilters, enabled: boolean) {
  const { data: activeOrganization } = useActiveOrganization()
  const organizationId = activeOrganization?.id
  const query = toActivityQuery(filters)
  return useInfiniteQuery({
    queryKey: ['activity', organizationId ?? 'none', query] as const,
    queryFn: async ({ pageParam }) =>
      handleRes<ActivityResponse>(
        await api.activity.$get({ query: { ...query, cursor: pageParam } })
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: enabled && Boolean(organizationId),
    staleTime: 30_000,
    // It would load every page again. The refresh button is there for that.
    refetchOnWindowFocus: false,
  })
}

export function useExportActivity() {
  return useMutation({
    mutationFn: async (filters: ActivityFilters) => {
      const response = await api.activity.export.$get({ query: toActivityQuery(filters) })
      if (!response.ok) await handleRes(response as unknown as Response)
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = url
      link.download =
        /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ??
        'durabull-activity.csv'
      document.body.append(link)
      link.click()
      link.remove()
      // Some browsers start the download only after this function returns.
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
    },
  })
}
