import { expect, it } from 'vitest'
import { memberRoleInfo } from './member-roles'

it.each([
  ['owner', 'Owner'],
  ['owner,admin', 'Owner'],
  ['admin', 'Admin'],
  ['member', 'Member'],
  ['viewer', 'Viewer'],
  // The server lets these only read.
  ['member,viewer', 'Viewer'],
  ['support', 'Viewer'],
  ['', 'Viewer'],
])('describes the stored role "%s" by what it can do', (stored, label) => {
  expect(memberRoleInfo(stored).label).toBe(label)
})
