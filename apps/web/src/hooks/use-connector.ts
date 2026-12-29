import { trackEvent } from '@durabull/analytics/browser'
import { AnalyticsEvents } from '@durabull/analytics/events'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { connectionsQueryKey } from '@/components/connection-provider'
import { api, handleRes, type InferResponseType } from '@/lib/api'
import { PLAN_USAGE_META } from '@/lib/plan-usage'

type ConnectorResponse = InferResponseType<(typeof api.connectors)[':id']['$get'], 200>
type CreateResponse = InferResponseType<(typeof api.connectors)['$post'], 201>
type CheckResponse = InferResponseType<(typeof api.connectors)[':id']['check']['$post'], 200>
type RotateResponse = InferResponseType<(typeof api.connectors)[':id']['rotate']['$post'], 200>

export type ConnectorStatus = ConnectorResponse['connector']

const connectorKey = (id: string) => ['connector', id] as const

/**
 * Whether the private-network connector of a connection is there. `watch` is for a screen that is
 * waiting for it; anywhere else a slow refresh is enough.
 */
export function useConnectorStatus(connectionId: string | null, { watch = false } = {}) {
  return useQuery({
    queryKey: connectorKey(connectionId ?? ''),
    queryFn: async () => {
      const res = await api.connectors[':id'].$get({ param: { id: connectionId! } })
      return (await handleRes<ConnectorResponse>(res)).connector
    },
    enabled: connectionId !== null,
    refetchInterval: (query) => (watch && query.state.data?.state !== 'online' ? 3_000 : 30_000),
  })
}

/**
 * Creates a connection reached through the connector. The caller refreshes the list of connections
 * (`useRefreshConnections`), because that can navigate away from the token, which is shown once.
 */
export function useCreatePrivateConnection() {
  return useMutation({
    meta: PLAN_USAGE_META,
    mutationFn: async (json: {
      name: string
      environment?: 'development' | 'staging' | 'production'
      isDefault?: boolean
      prefix?: string
    }) => handleRes<CreateResponse>(await api.connectors.$post({ json })),
    onSuccess: ({ connection }) => {
      trackEvent(AnalyticsEvents.CONNECTION_CREATED, {
        connection_id: connection.id,
        connection_name: connection.name,
        connection_environment: connection.environment ?? undefined,
        is_default: connection.isDefault,
        success: true,
      })
    },
  })
}

export function useRefreshConnections() {
  const queryClient = useQueryClient()
  return useCallback(
    () => queryClient.invalidateQueries({ queryKey: connectionsQueryKey }),
    [queryClient]
  )
}

/** Asks Redis for a sign of life through the connector. */
export function useCheckConnector(connectionId: string) {
  return useMutation({
    mutationFn: async () =>
      handleRes<CheckResponse>(
        await api.connectors[':id'].check.$post({ param: { id: connectionId } })
      ),
  })
}

export function useRotateConnectorToken(connectionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () =>
      handleRes<RotateResponse>(
        await api.connectors[':id'].rotate.$post({ param: { id: connectionId } })
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: connectorKey(connectionId) }),
  })
}

export function useRevokeConnectorToken(connectionId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () =>
      handleRes(await api.connectors[':id'].revoke.$post({ param: { id: connectionId } })),
    onSettled: () => queryClient.invalidateQueries({ queryKey: connectorKey(connectionId) }),
  })
}
