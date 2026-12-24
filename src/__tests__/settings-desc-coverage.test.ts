// Every Settings registry key carries a description in both dashboard languages, and the settings
// rows never show a raw i18n key or a raw {placeholder}: with no translation, the registry description
// is the text. The browser modules are loaded the way status-block-ui.test.ts does it (stubbed window,
// localStorage and fetch), so the real lang files, i18n.js tOr() and setting-desc.js are under test.
import { describe, it, expect, vi, beforeAll } from 'vitest'
import { SETTINGS_REGISTRY } from '../config-registry.js'

type Dict = Record<string, string>

let hu: Dict
let en: Dict
let tOr: (key: string, fallback: string) => string
let settingDescText: (def: { key: string; description: string }) => string

// i18n.js keeps reading `window` after it has loaded, so the same object is used for the lang files too.
const fakeWindow: { _i18n?: Record<string, Dict>; _brandTokens?: Record<string, string> } = {}

beforeAll(async () => {
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false })))
  // The brand tokens the dashboard publishes at start-up, so {agentId} and friends get filled in.
  fakeWindow._brandTokens = { brand: 'Marveen', bot: 'Marveen', agentId: 'marveen' }
  // @ts-expect-error a browser ES module without type declarations
  await import('../../web/lang/hu.js')
  // @ts-expect-error a browser ES module without type declarations
  await import('../../web/lang/en.js')
  // @ts-expect-error a browser ES module without type declarations
  ;({ tOr } = await import('../../web/modules/i18n.js'))
  // @ts-expect-error a browser ES module without type declarations
  ;({ settingDescText } = await import('../../web/modules/setting-desc.js'))
  hu = fakeWindow._i18n!.hu
  en = fakeWindow._i18n!.en
})

const descKey = (key: string) => `settings.desc.${key}`
const unresolved = (s: string) => /\{\w+\}/.test(s)

describe('settings registry descriptions', () => {
  it('every registry key has a non-empty settings.desc in en and in hu', () => {
    const missing: string[] = []
    for (const def of SETTINGS_REGISTRY) {
      for (const [lang, dict] of [['en', en], ['hu', hu]] as const) {
        const text = dict[descKey(def.key)]
        if (typeof text !== 'string' || text.trim() === '') missing.push(`${lang}:${def.key}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('the registry has settings.desc entries only for real registry keys (no orphan texts)', () => {
    const keys = new Set(SETTINGS_REGISTRY.map((d) => d.key))
    const orphans = [...new Set([...Object.keys(en), ...Object.keys(hu)])]
      .filter((k) => k.startsWith('settings.desc.'))
      .map((k) => k.slice('settings.desc.'.length))
      .filter((k) => !keys.has(k))
    expect(orphans).toEqual([])
  })

  it('no description shows a raw {placeholder} once the brand tokens are set', () => {
    // What the row renders (the active language is hu here): the text after substitution.
    const raw: string[] = []
    for (const def of SETTINGS_REGISTRY) {
      const shown = settingDescText(def)
      if (unresolved(shown)) raw.push(`${def.key}: ${shown.match(/\{\w+\}/)?.[0]}`)
    }
    expect(raw).toEqual([])
  })

  it('tOr returns the translation of the active language when one exists', () => {
    // localStorage is empty and the server default fetch fails, so the active language is hu.
    expect(tOr(descKey('OLLAMA_URL'), 'fallback')).toBe(hu[descKey('OLLAMA_URL')])
  })

  it('tOr fills in the brand tokens the way t() does', () => {
    expect(tOr(descKey('DASHBOARD_PUBLIC_URL'), '')).toContain('marveen.example.com')
    expect(tOr(descKey('DASHBOARD_PUBLIC_URL'), '')).not.toContain('{agentId}')
  })

  it('tOr returns the given text when neither language has the key', () => {
    expect(tOr(descKey('NO_SUCH_SETTING_KEY'), 'registry text')).toBe('registry text')
  })

  it('a settings row with no translation shows the registry description, never the raw key', () => {
    const untranslated = { key: 'NO_SUCH_SETTING_KEY', description: 'Registry text for the row.' }
    expect(settingDescText(untranslated)).toBe('Registry text for the row.')
    expect(settingDescText(untranslated)).not.toBe(descKey(untranslated.key))
  })

  it('a settings row shows the translation when there is one', () => {
    // The active language is hu here (see tOr above), so each row must show the hu text, brand tokens filled in.
    for (const def of SETTINGS_REGISTRY) {
      const shown = settingDescText(def)
      const expected = hu[descKey(def.key)].replace(/\{(\w+)\}/g, (m, k: string) => fakeWindow._brandTokens?.[k] ?? m)
      expect(shown, def.key).toBe(expected)
    }
  })
})
