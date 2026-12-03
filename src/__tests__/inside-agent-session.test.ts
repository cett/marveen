// The skip decision of the owner-only cells, as a pure function of its facts (see helpers/inside-agent-session.ts).
import { describe, expect, it } from 'vitest'
import { skipFor } from './helpers/inside-agent-session.js'

describe('skipFor: the owner-only cells skip only inside an agent session, outside CI', () => {
  it('inside an agent session with CI set: throws, a configuration error and not a skip', () => {
    expect(() => skipFor(true, true, 'owner-only cell')).toThrow(/Configuration error, not a skip/)
    expect(() => skipFor(true, true, 'owner-only cell')).toThrow(/owner-only cell/)
  })

  it('inside an agent session outside CI: skips', () => {
    expect(skipFor(true, false, 'owner-only cell')).toBe(true)
  })

  it('outside an agent session: runs, with or without CI', () => {
    expect(skipFor(false, false, 'owner-only cell')).toBe(false)
    expect(skipFor(false, true, 'owner-only cell')).toBe(false)
  })
})
