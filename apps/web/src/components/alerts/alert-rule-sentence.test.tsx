import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import {
  type AlertRuleDraft,
  buildSentenceTokens,
  createAlertRuleDraft,
} from '@/components/alerts/alert-rule-form'
import { AlertRuleSentence } from '@/components/alerts/alert-rule-sentence'

function renderSentence(draft: Partial<AlertRuleDraft>) {
  const tokens = buildSentenceTokens({ ...createAlertRuleDraft(), ...draft })
  render(<AlertRuleSentence tokens={tokens} />)
  return screen.getByTestId('alert-rule-sentence')
}

describe('AlertRuleSentence', () => {
  it.each([
    ['workers_missing', 'When any queue has no workers for 5 min while jobs wait, notify'],
    ['backlog', 'When any queue has ≥ 1,000 waiting jobs for 10 min, notify'],
    ['schedule_missed', 'When any queue has a scheduled job that is 10 min late, notify'],
    ['queue_stalled', 'When any queue records no completions for 10 min while jobs wait, notify'],
  ] as const)('says that one queue is enough for %s', (type, text) => {
    expect(renderSentence({ type, queueFilterMode: 'exclude' })).toHaveTextContent(text)
  })

  it.each([
    [['email'], 'When email has no workers'],
    [['email', 'sms'], 'When email or sms has no workers'],
    [['a', 'b', 'c'], 'When any of 3 queues has no workers'],
  ])('does so for selected queues: %j', (selectedQueueNames, text) => {
    const draft = { type: 'workers_missing', queueFilterMode: 'include' } as const
    expect(renderSentence({ ...draft, selectedQueueNames })).toHaveTextContent(text)
  })

  it('keeps punctuation behind the last word of the token before it', () => {
    renderSentence({ type: 'queue_stalled' })
    expect(screen.getByTestId('sentence-token-condition').parentElement?.textContent).toMatch(/,$/)
    expect(screen.getByTestId('sentence-token-cooldown').parentElement?.textContent).toMatch(/\.$/)
    expect(screen.getByRole('button', { name: /while jobs wait$/ })).toBeInTheDocument()
  })
})
