// The skip decision of the owner-only cells, as a pure function of its facts (see helpers/inside-agent-session.ts), and the
// same decision end to end: the helper reads CI and the guard itself, so the CI argument must come from the environment.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

describe('skipOwnerOnlyCell: the CI environment variable and the guard, end to end', () => {
  beforeEach(() => {
    vi.resetModules()
    // the guard reports an agent session, whatever the real process table says
    vi.doMock('../agent-session-guard.js', () => ({
      agentSessionGuard: () => ({ refuse: true, reason: 'mocked agent session' }),
      realGuardDeps: () => ({ env: {}, pid: 1, proc: () => undefined, panes: () => [] }),
    }))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.doUnmock('../agent-session-guard.js')
    vi.resetModules()
  })

  it('inside an agent session with CI=1 in the environment: throws (a configuration error), it does not skip', async () => {
    vi.stubEnv('CI', '1')
    const helper = await import('./helpers/inside-agent-session.js')
    expect(() => helper.skipOwnerOnlyCell('owner cell')).toThrow(/Configuration error, not a skip/)
  })

  it('inside an agent session without CI in the environment: skips', async () => {
    vi.stubEnv('CI', '')
    const helper = await import('./helpers/inside-agent-session.js')
    expect(helper.skipOwnerOnlyCell('owner cell')).toBe(true)
  })
})
