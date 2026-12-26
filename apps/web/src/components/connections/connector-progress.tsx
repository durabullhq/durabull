import { CircleAlert, CircleCheck } from 'lucide-react'
import { useEffect, useEffectEvent } from 'react'
import { ConnectorState } from '@/components/connections/connector-state'
import { Button } from '@/components/ui/button'
import { useCheckConnector, useConnectorStatus } from '@/hooks/use-connector'

/** Live state of a connector, and one request to Redis as soon as it is online. */
export function ConnectorProgress({
  connectionId,
  onReady,
}: {
  connectionId: string
  onReady?: () => void
}) {
  const { data: status, error } = useConnectorStatus(connectionId, { watch: true })
  const check = useCheckConnector(connectionId)
  const online = status?.state === 'online'
  const { mutate, reset } = check

  // Always the current onReady, and a new one does not start another check.
  const redisAnswered = useEffectEvent(() => onReady?.())
  useEffect(() => {
    if (!online) {
      reset()
      return
    }
    mutate(undefined, { onSuccess: (result) => result.ok && redisAnswered() })
  }, [online, mutate, reset])

  const problem = check.error?.message ?? (check.data?.ok === false ? check.data.message : null)
  return (
    <div className="space-y-2 rounded-md border bg-muted/40 px-3 py-2.5">
      {status ? (
        <ConnectorState status={status} />
      ) : (
        <p className="text-[13px] text-muted-foreground">{error?.message ?? 'Loading…'}</p>
      )}
      {check.data?.ok ? (
        <p className="flex items-center gap-2 text-xs text-status-success">
          <CircleCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />
          Redis answered in {check.data.latencyMs} ms.
        </p>
      ) : problem ? (
        <div className="flex items-start gap-2 text-xs text-status-danger" role="alert">
          <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="flex-1">{problem}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={check.isPending}
            onClick={() => mutate(undefined, { onSuccess: (result) => result.ok && onReady?.() })}
          >
            Check again
          </Button>
        </div>
      ) : check.isPending ? (
        <p className="text-xs text-muted-foreground">Asking Redis…</p>
      ) : null}
    </div>
  )
}
