import { useState } from 'react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { ConnectorDocsLink } from '@/components/connections/connector-docs-link'
import { ConnectorProgress } from '@/components/connections/connector-progress'
import { ConnectorSetup } from '@/components/connections/connector-setup'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  useConnectorStatus,
  useRevokeConnectorToken,
  useRotateConnectorToken,
} from '@/hooks/use-connector'

/** State and token of an existing private connection. */
export function ConnectorDialog({
  connection,
  canManage,
  onClose,
}: {
  connection: { id: string; name: string }
  /** Owners and admins only; the server enforces it too. */
  canManage: boolean
  onClose: () => void
}) {
  const rotate = useRotateConnectorToken(connection.id)
  const revoke = useRevokeConnectorToken(connection.id)
  const { data: status } = useConnectorStatus(connection.id, { watch: true })
  const [confirming, setConfirming] = useState<'rotate' | 'revoke' | null>(null)
  const token = rotate.data?.token
  const revoked = status?.state === 'revoked'
  const error = rotate.error ?? revoke.error
  // The new token is shown once, so nobody may leave before it is there.
  const close = () => {
    if (!rotate.isPending) onClose()
  }

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && close()}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>Connector of {connection.name}</DialogTitle>
            <DialogDescription>
              A program in your network that connects this Redis to Durabull.
            </DialogDescription>
          </DialogHeader>
          {token ? (
            <ConnectorSetup connectionId={connection.id} token={token} replaces />
          ) : (
            <div className="space-y-3">
              <ConnectorProgress connectionId={connection.id} />
              <p className="text-xs text-muted-foreground">
                {revoked
                  ? 'Nothing can connect until there is a new token.'
                  : 'If it is offline, check that the connector runs and read its log.'}{' '}
                <ConnectorDocsLink />
              </p>
            </div>
          )}
          {error ? (
            <p role="alert" className="text-[13px] text-status-danger">
              {error.message}
            </p>
          ) : null}
          <DialogFooter>
            {canManage ? (
              <>
                {!revoked ? (
                  <Button
                    variant="outline"
                    className="text-status-danger"
                    disabled={revoke.isPending}
                    onClick={() => setConfirming('revoke')}
                  >
                    Revoke token
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  disabled={rotate.isPending}
                  onClick={() => (revoked ? rotate.mutate() : setConfirming('rotate'))}
                >
                  {revoked ? 'Create token' : 'Replace token'}
                </Button>
              </>
            ) : null}
            <Button disabled={rotate.isPending} onClick={close}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={confirming === 'revoke' ? 'Revoke token' : 'Replace token'}
        description={
          confirming === 'revoke'
            ? 'The connector is disconnected now. Queues, workers and alerts of this connection stay unavailable until you create a new token.'
            : 'The connector is disconnected now, and works again once you start it with the new token.'
        }
        confirmLabel={confirming === 'revoke' ? 'Revoke' : 'Replace'}
        destructive
        isConfirming={rotate.isPending || revoke.isPending}
        onConfirm={() => {
          const done = { onSettled: () => setConfirming(null) }
          // The new token is shown whatever the last known state says, until it is revoked here.
          if (confirming === 'revoke')
            revoke.mutate(undefined, { ...done, onSuccess: rotate.reset })
          else rotate.mutate(undefined, done)
        }}
      />
    </>
  )
}
