import { useId } from 'react'
import { cn } from '@/lib/utils'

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
