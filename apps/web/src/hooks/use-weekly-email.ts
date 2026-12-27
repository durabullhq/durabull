import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchApi } from '@/lib/api'

export interface WeeklyEmailPreference {
  /** Whether this server sends the summary at all. */
  enabled: boolean
  subscribed: boolean
  emailVerified: boolean
}

const PATH = '/api/user-settings/weekly-email'
const queryKey = ['weekly-email'] as const

export function useWeeklyEmail() {
  return useQuery({ queryKey, queryFn: () => fetchApi<WeeklyEmailPreference>(PATH) })
}

export function useUpdateWeeklyEmail() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (subscribed: boolean) =>
      fetchApi<{ subscribed: boolean }>(PATH, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscribed }),
      }),
    onSuccess: ({ subscribed }) =>
      queryClient.setQueryData<WeeklyEmailPreference>(
        queryKey,
        (current) => current && { ...current, subscribed }
      ),
  })
}
