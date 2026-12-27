import { useState } from 'react'
import { ConnectorDocsLink } from '@/components/connections/connector-docs-link'
import { ConnectorProgress } from '@/components/connections/connector-progress'
import { CopyButton } from '@/components/settings/settings-layout'
import { SEGMENTED_GROUP_CLASS, segmentedItemClass } from '@/components/ui/segmented'
import { connectorCommand, connectorContainer } from '@/lib/connector-command'

/** The new token inside a command to copy, and what the connector is doing. */
export function ConnectorSetup({
  connectionId,
  token,
  replaces = false,
  onReady,
}: {
  connectionId: string
  token: string
  /** There was a token before, so there can be a container with it. */
  replaces?: boolean
  /** Redis answered through the connector. */
  onReady?: () => void
}) {
  const [runner, setRunner] = useState<'docker' | 'bunx'>('docker')
  const command = connectorCommand(runner, connectionId, token)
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
      {/* No width of its own, or the long token would widen the dialog around it. The first class keeps
          the token out of session recordings. */}
      <pre
        className="ph-no-capture w-0 min-w-full overflow-x-auto rounded-md border bg-muted px-3 py-2.5 font-mono text-xs leading-5"
        data-testid="connector-command"
      >
        {command}
      </pre>
      {replaces && runner === 'docker' ? (
        <p className="text-xs text-muted-foreground">
          The old container has the same name. Note its Redis address and other settings, then
          remove it before you run this:{' '}
          <code className="font-mono">docker rm -f {connectorContainer(connectionId)}</code>
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        The token is shown once. Keep it like a password: whoever has it can act as this Redis.{' '}
        <ConnectorDocsLink />
      </p>
      <ConnectorProgress connectionId={connectionId} onReady={onReady} />
    </div>
  )
}
