import { describe, expect, it } from 'vitest'
import {
  formatStarCount,
  initialStarPromptState,
  markStarred,
  recordActiveDay,
  STAR_PROMPT_MAX_SNOOZES,
  STAR_PROMPT_SNOOZE_MS,
  shouldShowStarPrompt,
  snoozeStarPrompt,
} from './github-star'

const DAY = 24 * 60 * 60 * 1000
const START = Date.UTC(2026, 0, 1, 12)

function engaged() {
  let state = initialStarPromptState(START)
  state = recordActiveDay(state, START + DAY)
  state = recordActiveDay(state, START + 2 * DAY)
  return state
}

describe('github star prompt state', () => {
  it('never asks in the first session', () => {
    expect(shouldShowStarPrompt(initialStarPromptState(START), START)).toBe(false)
  })

  it('counts each day once', () => {
    let state = initialStarPromptState(START)
    state = recordActiveDay(state, START + 1000)
    state = recordActiveDay(state, START + 2000)
    expect(state.activeDays).toBe(1)
    expect(recordActiveDay(state, START + DAY).activeDays).toBe(2)
  })

  it('asks after three active days spread over two days', () => {
    expect(shouldShowStarPrompt(engaged(), START + 2 * DAY)).toBe(true)
  })

  it('waits for the minimum age even with enough active days', () => {
    let state = initialStarPromptState(START)
    state = recordActiveDay(state, START + 12 * 60 * 60 * 1000)
    state = recordActiveDay(state, START + 36 * 60 * 60 * 1000)
    expect(state.activeDays).toBe(3)
    expect(shouldShowStarPrompt(state, START + 36 * 60 * 60 * 1000)).toBe(false)
  })

  it('snoozes, then stops asking after the last snooze', () => {
    const asked = START + 2 * DAY
    let state = snoozeStarPrompt(engaged(), asked)
    expect(shouldShowStarPrompt(state, asked + DAY)).toBe(false)
    expect(shouldShowStarPrompt(state, asked + STAR_PROMPT_SNOOZE_MS)).toBe(true)
    for (let i = 1; i < STAR_PROMPT_MAX_SNOOZES; i++) {
      state = snoozeStarPrompt(state, asked + STAR_PROMPT_SNOOZE_MS)
    }
    expect(state.done).toBe('declined')
    expect(shouldShowStarPrompt(state, asked + 10 * STAR_PROMPT_SNOOZE_MS)).toBe(false)
  })

  it('never undoes a finished prompt when snoozed', () => {
    const starred = markStarred(engaged())
    expect(snoozeStarPrompt(starred, START + 3 * DAY)).toBe(starred)
  })

  it('never asks again once starred', () => {
    const state = markStarred(engaged())
    expect(shouldShowStarPrompt(state, START + 100 * DAY)).toBe(false)
  })
})

describe('formatStarCount', () => {
  it('hides small or unknown counts', () => {
    expect(formatStarCount(null)).toBeNull()
    expect(formatStarCount(40)).toBeNull()
    expect(formatStarCount(2500)).toBe('2.5k')
  })
})
