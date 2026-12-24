// Every Settings registry key carries a description in both dashboard languages, and the settings
// rows never show a raw i18n key: with no translation, the registry description is the text.
// The browser modules are loaded the way status-block-ui.test.ts does it (stubbed window, localStorage
// and fetch), so the real web/modules/i18n.js tOr() and the real lang files are under test.
import { describe, it, expect, vi, beforeAll } from 'vitest'
import { SETTINGS_REGISTRY } from '../config-registry.js'

type Dict = Record<string, string>

let hu: Dict
let en: Dict
let tOr: (key: string, fallback: string) => string

// i18n.js keeps reading `window` after it has loaded, so the same object is used for the lang files too.
const fakeWindow: { _i18n?: Record<string, Dict> } = {}

beforeAll(async () => {
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false })))
  // @ts-expect-error a browser ES module without type declarations
  await import('../../web/lang/hu.js')
  // @ts-expect-error a browser ES module without type declarations
  await import('../../web/lang/en.js')
  // @ts-expect-error a browser ES module without type declarations
  ;({ tOr } = await import('../../web/modules/i18n.js'))
  hu = fakeWindow._i18n!.hu
  en = fakeWindow._i18n!.en
})

const descKey = (key: string) => `settings.desc.${key}`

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
    const orphans = Object.keys(en)
      .filter((k) => k.startsWith('settings.desc.'))
      .map((k) => k.slice('settings.desc.'.length))
      .filter((k) => !keys.has(k))
    expect(orphans).toEqual([])
  })

  it('tOr returns the translation of the active language when one exists', () => {
    // localStorage is empty and the server default fetch fails, so the active language is hu.
    expect(tOr(descKey('OLLAMA_URL'), 'fallback')).toBe(hu[descKey('OLLAMA_URL')])
  })

  it('tOr returns the given text when neither language has the key', () => {
    expect(tOr(descKey('NO_SUCH_SETTING_KEY'), 'registry text')).toBe('registry text')
  })

  it('a settings row with no translation shows the registry description, never the raw key', () => {
    for (const def of SETTINGS_REGISTRY) {
      const shown = tOr(descKey(def.key), def.description)
      expect(shown, def.key).not.toBe(descKey(def.key))
      expect(shown.trim(), def.key).not.toBe('')
    }
  })
})
