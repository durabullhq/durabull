import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { buildSentenceTokens, createAlertRuleDraft } from '@/components/alerts/alert-rule-form'
import { AlertRuleSentence } from '@/components/alerts/alert-rule-sentence'

function renderSentence(selectedQueueNames: string[]) {
  const tokens = buildSentenceTokens({
    ...createAlertRuleDraft(),
    type: 'queue_stalled',
    queueFilterMode: 'include',
    selectedQueueNames,
  })
  render(<AlertRuleSentence tokens={tokens} />)
  return screen.getByTestId('alert-rule-sentence')
}

describe('AlertRuleSentence', () => {
  it('uses the verb that fits the number of queues', () => {
    const one = renderSentence(['email'])
    expect(one).toHaveTextContent('When email records no completions')
  })

  it('uses the plural for several queues', () => {
    const several = renderSentence(['a', 'b', 'c'])
    expect(several).toHaveTextContent('When 3 queues record no completions')
  })

  it('keeps punctuation in one box with the token before it', () => {
    renderSentence(['email'])
    for (const [token, mark] of [
      ['condition', ','],
      ['cooldown', '.'],
    ]) {
      const box = screen.getByTestId(`sentence-token-${token}`).parentElement
      expect(box).toHaveClass('inline-flex')
      expect(box?.textContent?.endsWith(mark ?? '')).toBe(true)
    }
  })
})
