import { CopyButton } from '@/components/settings/settings-layout'
import { useAppConfig } from '@/hooks/use-app-config'

/**
 * The addresses to allow in front of a Redis that only accepts known clients. Shows nothing unless
 * the operator of this deployment has listed them.
 */
export function OutboundAddresses() {
  const { config } = useAppConfig()
  // An API from before this field existed leaves it out while a release is being replaced.
  const addresses = config.outboundAddresses ?? []
  if (addresses.length === 0) return null

  return (
    <div className="space-y-1 text-xs leading-4 text-muted-foreground">
      <p>
        Does your Redis only accept known addresses? Allow{' '}
        {addresses.length === 1 ? 'this one' : 'these'}. Other services can share{' '}
        {addresses.length === 1 ? 'it' : 'them'}, so keep a password and TLS on.
      </p>
      <div className="flex items-start gap-1">
        <code className="min-w-0 break-words py-1 font-mono text-foreground">
          {addresses.join(', ')}
        </code>
        <CopyButton value={addresses.join('\n')} label="outbound addresses" />
      </div>
    </div>
  )
}
