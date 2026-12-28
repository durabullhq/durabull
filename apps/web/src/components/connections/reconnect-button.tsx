import { Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useReconnectConnection } from '@/hooks/use-connections'

/** Tries a connection whose Redis was gone. It resumes only if Redis answers. For owners and admins. */
export function ReconnectButton({
  connectionId,
  connectionName,
}: {
  connectionId: string
  connectionName: string
}) {
  const reconnect = useReconnectConnection()
  return (
    <Button
      size="xs"
      disabled={reconnect.isPending}
      aria-label={`Reconnect ${connectionName}`}
      onClick={() =>
        reconnect.mutate(connectionId, {
          onSuccess: () => toast.success(`${connectionName} is connected again`),
          onError: (error) =>
            toast.error(`${connectionName} still cannot be reached`, {
              description: error.message,
            }),
        })
      }
    >
      {reconnect.isPending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : null}
      {reconnect.isPending ? 'Connecting…' : 'Reconnect'}
    </Button>
  )
}
