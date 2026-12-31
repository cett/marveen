// The manual-revoke guide in hu.js and en.js tells the owner which line to
// delete from authorized_keys. A key enrolled after the rename carries the
// written prefix; a device paired before it still carries the legacy one. A
// guide that names only one of them leaves a live key behind, so both must be
// named, and the names must follow the constants the code actually uses.
import { describe, it, expect, beforeAll } from 'vitest'
import { COMMENT_PREFIX, LEGACY_COMMENT_PREFIX } from '../remote-enroll-core.js'

const KEY = 'auth.devices.revoke_ssh_warning'
let hu: Record<string, string>
let en: Record<string, string>

beforeAll(async () => {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window ||= {} as Record<string, unknown>
  await import(/* @vite-ignore */ '../../web/lang/hu.js' as string)
  await import(/* @vite-ignore */ '../../web/lang/en.js' as string)
  const i18n = (globalThis as unknown as { window: { _i18n: Record<string, Record<string, string>> } }).window._i18n
  hu = i18n.hu
  en = i18n.en
})

describe('revoke guide names the written and the legacy comment prefix', () => {
  it('the written prefix constant is fleet-remote: (the guide must name what new enrollments write)', () => {
    expect(COMMENT_PREFIX).toBe('fleet-remote:')
  })

  it('en.js guide contains the written prefix', () => {
    expect(en[KEY]).toContain(COMMENT_PREFIX)
  })

  it('hu.js guide contains the written prefix', () => {
    expect(hu[KEY]).toContain(COMMENT_PREFIX)
  })

  it('en.js guide contains the legacy prefix for pre-rename devices', () => {
    expect(en[KEY]).toContain(LEGACY_COMMENT_PREFIX)
  })

  it('hu.js guide contains the legacy prefix for pre-rename devices', () => {
    expect(hu[KEY]).toContain(LEGACY_COMMENT_PREFIX)
  })
})
