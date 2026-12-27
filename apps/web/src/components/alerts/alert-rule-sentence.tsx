import type { SentenceToken } from '@/components/alerts/alert-rule-form'
import { cn } from '@/lib/utils'

interface AlertRuleSentenceProps {
  tokens: SentenceToken[]
  /** Called before the default scroll/focus, e.g. to open a collapsed panel. */
  onTokenClick?: (token: SentenceToken) => void
}

function focusPanel(targetId: string) {
  const element = document.getElementById(targetId)
  if (!element) return
  element.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  element.focus?.({ preventScroll: true })
}

function TokenButton({
  token,
  onTokenClick,
  after,
}: {
  token: SentenceToken
  /** Punctuation that has to stay on the line on which the token ends. */
  after?: string
  onTokenClick?: (token: SentenceToken) => void
}) {
  const button = (
    <button
      type="button"
      data-testid={`sentence-token-${token.key}`}
      className={cn(
        'mx-0.5 inline rounded-md px-1.5 py-0.5 text-left align-baseline transition-colors [box-decoration-break:clone] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
        token.set
          ? 'bg-muted font-medium text-foreground hover:bg-accent'
          : 'border border-dashed border-border-strong italic text-muted-foreground hover:text-foreground',
        token.invalid && 'bg-destructive/10 text-status-danger hover:bg-destructive/15'
      )}
      onClick={() => {
        onTokenClick?.(token)
        requestAnimationFrame(() => focusPanel(token.targetId))
      }}
    >
      {token.set ? token.label : `[${token.label}]`}
    </button>
  )
  // A line may always break after a button, even before a comma. Inside a flex box it cannot.
  return after ? (
    <span className="inline-flex max-w-full items-end">
      {button}
      <span className="pb-0.5">{after}</span>
    </span>
  ) : (
    button
  )
}

/**
 * Live sentence preview of the alert rule draft: "When [queues] records
 * [condition], notify [routes] — [cooldown]." Each token scrolls to and
 * focuses its builder panel.
 */
export function AlertRuleSentence({ tokens, onTokenClick }: AlertRuleSentenceProps) {
  const byKey = (key: SentenceToken['key']) => tokens.find((token) => token.key === key)
  const queues = byKey('queues')
  const condition = byKey('condition')
  const routes = byKey('routes')
  const cooldown = byKey('cooldown')

  return (
    <p
      className="min-w-0 text-[13px] leading-7 text-muted-foreground"
      data-testid="alert-rule-sentence"
    >
      When {queues ? <TokenButton token={queues} onTokenClick={onTokenClick} /> : null}{' '}
      {queues?.plural ? 'record' : 'records'}{' '}
      {condition ? <TokenButton token={condition} onTokenClick={onTokenClick} after="," /> : null}{' '}
      notify {routes ? <TokenButton token={routes} onTokenClick={onTokenClick} /> : null} —{' '}
      {cooldown ? <TokenButton token={cooldown} onTokenClick={onTokenClick} after="." /> : null}
    </p>
  )
}
