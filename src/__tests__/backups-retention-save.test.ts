// The Backups page retention Save button: the real web/modules/backups.js against a minimal fake DOM. A selection that still
// matches the value the server reported sends nothing (an off-list value such as 7 from .env included); a changed selection
// sends one POST with the new count.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

type Fake = Record<string, any>
let initBackups: () => void
// set from the start: the import in beforeAll already fetches (the language file), before the first beforeEach
let els: Record<string, Fake> = {}
let calls: { url: string; method: string; body?: string }[] = []
let storedValue = '30'
// how GET /api/settings fails in a test: a network error, or an HTTP error with a JSON body
let settingsFailure: 'none' | 'network' | 'http' = 'none'

function makeEl(): Fake {
  const listeners: Record<string, Array<() => unknown>> = {}
  const el: Fake = {
    textContent: '', value: '', hidden: false, disabled: false, dataset: {}, options: [] as Fake[],
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener(type: string, fn: () => unknown) { (listeners[type] ??= []).push(fn) },
    listeners,
    replaceChildren(...nodes: Fake[]) {
      el.options = nodes
      const sel = nodes.find((n) => n.selected)
      if (sel) el.value = sel.value
    },
    appendChild() {}, remove() {}, focus() {}, scrollIntoView() {}, querySelectorAll: () => [], closest: () => null,
  }
  return el
}

function answer(url: string) {
  if (url.startsWith('/api/settings')) {
    return { settings: [{ key: 'BACKUP_KEEP', value: storedValue }] }
  }
  return { ok: true, backups: [], settings: [] }
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 10))
}

beforeAll(async () => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  vi.stubGlobal('document', {
    getElementById(id: string) {
      els[id] ??= makeEl()
      return els[id]
    },
    createElement: () => makeEl(),
    body: { appendChild() {} },
  })
  vi.stubGlobal('fetch', vi.fn((url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body })
    const method = init?.method ?? 'GET'
    if (url.startsWith('/api/settings') && method === 'GET' && settingsFailure === 'network') {
      return Promise.reject(new Error('network down'))
    }
    if (url.startsWith('/api/settings') && method === 'GET' && settingsFailure === 'http') {
      const err = { error: 'internal' }
      return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve(err), text: () => Promise.resolve(JSON.stringify(err)) })
    }
    const body = answer(url)
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  }))
  // @ts-expect-error a browser ES module without type declarations
  ;({ initBackups } = await import('../../web/modules/backups.js'))
})

beforeEach(() => {
  els = {}
  calls = []
  settingsFailure = 'none'
  els.backupsKeepSelect = makeEl()
  els.backupsKeepSelect.options = ['10', '30', '60', '180'].map((v) => ({ value: v }))
})

async function openAndSave(stored: string, chosen: string) {
  storedValue = stored
  initBackups()
  await flush()
  els.backupsKeepSelect.value = chosen
  for (const fn of els.backupsSaveSettingsBtn.listeners.click ?? []) fn()
  await flush()
  return calls.filter((c) => c.method === 'POST' && c.url === '/api/settings')
}

describe('backups retention Save button: the notice text', () => {
  // the browser language files assign to window._i18n; the stubbed window of this file receives them
  it('the choose-a-value notice has a Hungarian and an English text', async () => {
    // @ts-expect-error a browser script without type declarations
    await import('../../web/lang/hu.js')
    // @ts-expect-error a browser script without type declarations
    await import('../../web/lang/en.js')
    const i18n = (globalThis as unknown as { window: { _i18n: Record<string, Record<string, string>> } }).window._i18n
    expect(i18n.hu?.['backups.settings.choose_value']).toBeTruthy()
    expect(i18n.en?.['backups.settings.choose_value']).toBeTruthy()
  })
})

describe('backups retention Save button', () => {
  it('an unchanged choice sends nothing', async () => {
    const posts = await openAndSave('30', '30')
    expect(posts).toHaveLength(0)
  })

  it('an unchanged off-list value (7 from .env) sends nothing and is not replaced by 10', async () => {
    const posts = await openAndSave('7', '7')
    expect(posts).toHaveLength(0)
    expect(els.backupsKeepSelect.value).toBe('7')
  })

  it('a changed choice sends one POST with the new count', async () => {
    const posts = await openAndSave('30', '60')
    expect(posts).toHaveLength(1)
    expect(JSON.parse(posts[0].body ?? '{}')).toEqual({ key: 'BACKUP_KEEP', value: '60' })
  })

  // the load failed, so the page does not know the stored value: the Save of 30 must reach the server, not say "no change"
  it('after a network error on load, saving 30 sends the POST (no stale 30 is assumed)', async () => {
    settingsFailure = 'network'
    const posts = await openAndSave('7', '30')
    expect(posts).toHaveLength(1)
    expect(JSON.parse(posts[0].body ?? '{}')).toEqual({ key: 'BACKUP_KEEP', value: '30' })
  })

  // the page shows no value after a failed load, so a Save without a choice must not send the default 30 (or NaN)
  it('after a network error on load, a Save without a choice sends nothing', async () => {
    settingsFailure = 'network'
    const posts = await openAndSave('90', '')
    expect(posts).toHaveLength(0)
  })

  it('after an HTTP error on load, saving 30 sends the POST', async () => {
    settingsFailure = 'http'
    const posts = await openAndSave('7', '30')
    expect(posts).toHaveLength(1)
    expect(JSON.parse(posts[0].body ?? '{}')).toEqual({ key: 'BACKUP_KEEP', value: '30' })
  })
})
