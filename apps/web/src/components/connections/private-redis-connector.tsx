import { CircleAlert, CircleCheck, ExternalLink, Loader2 } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { formatRelativeAlertTime } from '@/components/alerts/alert-primitives'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyButton } from '@/components/settings/settings-layout'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { SEGMENTED_GROUP_CLASS, segmentedItemClass } from '@/components/ui/segmented'
import {
  type ConnectorStatus,
  useCheckConnector,
  useConnectorStatus,
  useRevokeConnectorToken,
  useRotateConnectorToken,
} from '@/hooks/use-connector'
import { cn } from '@/lib/utils'

const DOCS_URL = 'https://durabull.io/documentation/getting-started/private-redis-connector'
const HOSTED_ORIGIN = 'https://app.durabull.io'

export type RedisNetwork = 'public' | 'private'

/** First question of the connect form: can Durabull dial this Redis itself? */
export function RedisNetworkChoice({
  value,
  onChange,
  disabled = false,
}: {
  value: RedisNetwork
  onChange: (value: RedisNetwork) => void
  disabled?: boolean
}) {
  const name = useId()
  return (
    <fieldset className="grid gap-2 sm:grid-cols-2" disabled={disabled}>
      <legend className="mb-1.5 text-[13px] font-medium">Where is your Redis?</legend>
      {(
        [
          ['public', 'Durabull can reach it', 'It has an address this server can connect to.'],
          [
            'private',
            'Redis is in a private network',
            'Run a small connector next to it. No inbound port.',
          ],
        ] as const
      ).map(([option, title, description]) => (
        <label
          key={option}
          className={cn(
            'flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2.5 transition-colors hover:border-border-strong',
            value === option && 'border-foreground bg-muted/40 hover:border-foreground'
          )}
        >
          <input
            type="radio"
            name={name}
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-foreground"
            checked={value === option}
            onChange={() => onChange(option)}
          />
          <span>
            <span className="block text-[13px] font-medium leading-4">{title}</span>
            <span className="mt-1 block text-xs text-muted-foreground">{description}</span>
          </span>
        </label>
      ))}
    </fieldset>
  )
}

/** The command a customer pastes. The Durabull address is only needed when it is not the default. */
export function connectorCommand(
  runner: 'docker' | 'bunx',
  token: string,
  origin: string = window.location.origin
): string {
  const variables = [
    `DURABULL_CONNECTOR_TOKEN=${token}`,
    'REDIS_URL=redis://your-redis:6379',
    ...(origin === HOSTED_ORIGIN ? [] : [`DURABULL_URL=${origin}`]),
  ]
  return runner === 'docker'
    ? [
        'docker run -d --name durabull-connector --restart unless-stopped',
        ...variables.map((variable) => `  -e ${variable}`),
        '  ghcr.io/durabullhq/redis-connector:1',
      ].join(' \\\n')
    : [...variables, 'bunx @durabull/redis-connector@1'].join(' \\\n')
}

const STATE: Record<ConnectorStatus['state'], { label: string; dot: string }> = {
  waiting: { label: 'Waiting for the connector', dot: 'bg-status-neutral' },
  online: { label: 'Connector online', dot: 'bg-status-success' },
  reconnecting: { label: 'Connector is reconnecting', dot: 'bg-status-warning' },
  offline: { label: 'Connector offline', dot: 'bg-status-danger' },
  revoked: { label: 'No valid token', dot: 'bg-status-danger' },
}

function ConnectorState({ status }: { status: ConnectorStatus }) {
  const { label, dot } = STATE[status.state]
  const details = [
    status.state !== 'online' && status.lastSeenAt
      ? `last seen ${formatRelativeAlertTime(status.lastSeenAt)}`
      : null,
    status.version ? `version ${status.version}` : null,
  ].filter(Boolean)
  return (
    <div className="flex items-center gap-2.5 text-[13px]" aria-live="polite">
      {status.state === 'waiting' ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden />
      ) : (
        <span className={cn('h-2 w-2 shrink-0 rounded-full', dot)} aria-hidden />
      )}
      <span className="font-medium">{label}</span>
      {details.length > 0 ? (
        <span className="text-xs text-muted-foreground">{details.join(' · ')}</span>
      ) : null}
    </div>
  )
}

/** Live state of a connector, and one request to Redis as soon as it is online. */
function ConnectorProgress({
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new onReady must not start another check
  useEffect(() => {
    if (!online) {
      reset()
      return
    }
    mutate(undefined, { onSuccess: (result) => result.ok && onReady?.() })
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

/** The new token inside a command to copy, and what the connector is doing. */
export function ConnectorSetup({
  connectionId,
  token,
  onReady,
}: {
  connectionId: string
  token: string
  /** Redis answered through the connector. */
  onReady?: () => void
}) {
  const [runner, setRunner] = useState<'docker' | 'bunx'>('docker')
  const command = connectorCommand(runner, token)
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-muted-foreground">
        Run this where Redis is reachable, with your own Redis address. The address and password
        stay on that machine.
      </p>
      <div className="flex items-center justify-between">
        <fieldset className={SEGMENTED_GROUP_CLASS} aria-label="How to run it">
          {(['docker', 'bunx'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={runner === option}
              className={segmentedItemClass(runner === option)}
              onClick={() => setRunner(option)}
            >
              {option === 'docker' ? 'Docker' : 'Bun'}
            </button>
          ))}
        </fieldset>
        <CopyButton value={command} label="command" />
      </div>
      <pre
        className="overflow-x-auto rounded-md border bg-muted px-3 py-2.5 font-mono text-xs leading-5"
        data-testid="connector-command"
      >
        {command}
      </pre>
      <p className="text-xs text-muted-foreground">
        The token is shown once. Keep it like a password: whoever has it can act as this Redis.{' '}
        <ConnectorDocsLink />
      </p>
      <ConnectorProgress connectionId={connectionId} onReady={onReady} />
    </div>
  )
}

function ConnectorDocsLink() {
  return (
    <a
      href={DOCS_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 font-medium text-foreground underline decoration-border-strong underline-offset-4 hover:decoration-foreground"
    >
      How the connector works
      <ExternalLink className="h-3 w-3" aria-hidden />
    </a>
  )
}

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

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle>Connector of {connection.name}</DialogTitle>
            <DialogDescription>
              A program in your network that connects this Redis to Durabull.
            </DialogDescription>
          </DialogHeader>
          {token && !revoked ? (
            <ConnectorSetup connectionId={connection.id} token={token} />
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
            <Button onClick={onClose}>Done</Button>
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
          if (confirming === 'revoke') revoke.mutate(undefined, done)
          else rotate.mutate(undefined, done)
        }}
      />
    </>
  )
}
