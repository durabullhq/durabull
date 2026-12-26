import { describe, expect, it } from 'vitest'
import { ApiError, isRoleDenial, isSettledError } from './api'

describe('role denials', () => {
  it.each([
    'org_admin_required',
    'read_only_role',
    'not_a_member',
  ])('treats %s as final and as a reason to reload the role', (code) => {
    const error = new ApiError('No', 403, { code })
    expect(isRoleDenial(error)).toBe(true)
    expect(isSettledError(error)).toBe(true)
  })

  it('leaves other refusals alone', () => {
    expect(isRoleDenial(new ApiError('No', 403, { code: 'feature_not_entitled' }))).toBe(false)
    expect(isRoleDenial(new ApiError('No', 403, {}))).toBe(false)
    expect(isRoleDenial(new Error('No'))).toBe(false)
  })
})
