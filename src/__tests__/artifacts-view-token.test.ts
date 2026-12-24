import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { signViewToken, verifyViewToken } from '../web/view-token.js'

// The .env layer and the dashboard token are fixtures here: no file is read, no token is created.
const fixture = vi.hoisted(() => ({ envFile: {} as Record<string, string>, dashboardToken: 'dashboard-token-fixture-0123456789abcdef' }))
vi.mock('../env.js', () => ({ readEnvFile: () => ({ ...fixture.envFile }) }))
vi.mock('../web/dashboard-auth.js', () => ({ loadOrCreateDashboardToken: () => fixture.dashboardToken }))

const NOW = 1_700_000_000
const LONG = 'a'.repeat(32)

beforeEach(() => {
  fixture.envFile = {}
})

afterEach(() => {
  delete process.env['ARTIFACT_HMAC_SECRET']
})

describe('signViewToken', () => {
  it('returns a 64-char hex token and an exp 5 minutes in the future', () => {
    const { token, exp } = signViewToken('artifact-id-1', NOW)
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(exp).toBe(NOW + 300)
  })

  it('produces different tokens for different artifact IDs', () => {
    const { token: t1 } = signViewToken('artifact-id-1', NOW)
    const { token: t2 } = signViewToken('artifact-id-2', NOW)
    expect(t1).not.toBe(t2)
  })
})

describe('verifyViewToken', () => {
  it('returns true for a valid token within TTL', () => {
    const { token, exp } = signViewToken('artifact-id-1', NOW)
    expect(verifyViewToken('artifact-id-1', token, exp, NOW + 60)).toBe(true)
  })

  it('returns false for an expired token', () => {
    const { token, exp } = signViewToken('artifact-id-1', NOW)
    expect(verifyViewToken('artifact-id-1', token, exp, NOW + 301)).toBe(false)
  })

  it('returns false when the artifact ID does not match', () => {
    const { token, exp } = signViewToken('artifact-id-1', NOW)
    expect(verifyViewToken('artifact-id-DIFFERENT', token, exp, NOW + 60)).toBe(false)
  })

  it('returns false for a tampered token (wrong hex)', () => {
    const { token, exp } = signViewToken('artifact-id-1', NOW)
    const tampered = token.replace(token[0], token[0] === 'a' ? 'b' : 'a')
    expect(verifyViewToken('artifact-id-1', tampered, exp, NOW + 60)).toBe(false)
  })

  it('returns false for a token with wrong length', () => {
    const { exp } = signViewToken('artifact-id-1', NOW)
    expect(verifyViewToken('artifact-id-1', 'short', exp, NOW + 60)).toBe(false)
  })
})

describe('ARTIFACT_HMAC_SECRET env var', () => {
  it('tokens signed with a custom secret verify successfully with the same secret', () => {
    process.env['ARTIFACT_HMAC_SECRET'] = 'test-secret-alpha-0123456789abcdef'
    const { token, exp } = signViewToken('artifact-id-1', NOW)
    expect(verifyViewToken('artifact-id-1', token, exp, NOW + 60)).toBe(true)
  })

  it('tokens signed with secret-A fail verification after secret changes to secret-B', () => {
    process.env['ARTIFACT_HMAC_SECRET'] = 'test-secret-alpha-0123456789abcdef'
    const { token, exp } = signViewToken('artifact-id-1', NOW)

    process.env['ARTIFACT_HMAC_SECRET'] = 'test-secret-beta-0123456789abcdef'
    expect(verifyViewToken('artifact-id-1', token, exp, NOW + 60)).toBe(false)
  })

  it('tokens are consistent: same inputs + same secret produce the same token', () => {
    process.env['ARTIFACT_HMAC_SECRET'] = 'test-secret-stable-0123456789abcdef'
    const { token: t1 } = signViewToken('artifact-id-1', NOW)
    const { token: t2 } = signViewToken('artifact-id-1', NOW)
    expect(t1).toBe(t2)
  })
})

describe('ARTIFACT_HMAC_SECRET sources and the length floor', () => {
  // the token a given key produces for artifact-id-1 at NOW (the scope signSync uses)
  const tokenWith = (key: string) => createHmac('sha256', key).update(`view:artifact-id-1:${NOW + 300}`).digest('hex')
  const signed = () => signViewToken('artifact-id-1', NOW).token

  it('a process environment value of 32 characters or more is the key', () => {
    process.env['ARTIFACT_HMAC_SECRET'] = 'b'.repeat(32)
    expect(signed()).toBe(tokenWith('b'.repeat(32)))
  })

  it('the .env value is the key when the process environment does not set it', () => {
    fixture.envFile = { ARTIFACT_HMAC_SECRET: LONG }
    expect(signed()).toBe(tokenWith(LONG))
  })

  it('the process environment wins over the .env value', () => {
    process.env['ARTIFACT_HMAC_SECRET'] = 'c'.repeat(32)
    fixture.envFile = { ARTIFACT_HMAC_SECRET: LONG }
    expect(signed()).toBe(tokenWith('c'.repeat(32)))
  })

  it('an empty process environment value is no key: the dashboard token signs, not an empty key', () => {
    process.env['ARTIFACT_HMAC_SECRET'] = ''
    fixture.envFile = { ARTIFACT_HMAC_SECRET: LONG }
    expect(signed()).toBe(tokenWith(fixture.dashboardToken))
    expect(signed()).not.toBe(tokenWith(''))
  })

  it('a short .env value falls back to the dashboard token', () => {
    fixture.envFile = { ARTIFACT_HMAC_SECRET: 'short-a' }
    expect(signed()).toBe(tokenWith(fixture.dashboardToken))
  })

  it('31 characters is too short, 32 is the key', () => {
    fixture.envFile = { ARTIFACT_HMAC_SECRET: 'd'.repeat(31) }
    expect(signed()).toBe(tokenWith(fixture.dashboardToken))
    fixture.envFile = { ARTIFACT_HMAC_SECRET: 'd'.repeat(32) }
    expect(signed()).toBe(tokenWith('d'.repeat(32)))
  })

  it('no value anywhere: the dashboard token signs', () => {
    expect(signed()).toBe(tokenWith(fixture.dashboardToken))
  })
})
