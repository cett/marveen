// The dashboard's localStorage keys moved from the "marveen" prefix to "fleet" (web/modules/storage.js): an old value
// is still picked up, a write lands under the new key only, and a removed token cannot come back from the old key.

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const store = new Map<string, string>()
beforeEach(() => {
  store.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)) },
    removeItem: (key: string) => { store.delete(key) },
  })
})
afterEach(() => { vi.unstubAllGlobals() })

// @ts-expect-error -- plain JS module of the dashboard, no types
const storage = () => import('../../web/modules/storage.js')

const RENAMED: ReadonlyArray<[string, string]> = [
  ['fleet-dashboard-token', 'marveen-dashboard-token'],
  ['fleet.lang', 'marveen.lang'],
  ['fleet.dev', 'marveen.dev'],
  ['fleet.sidebarGroups', 'marveen.sidebarGroups'],
  ['fleet.kanbanGroupBy', 'marveen.kanbanGroupBy'],
  ['fleet.kanbanSort', 'marveen.kanbanSort'],
  ['fleet.kanbanLabelFilter', 'marveen.kanbanLabelFilter'],
  ['fleet.kanbanHiddenColumns', 'marveen.kanbanHiddenColumns'],
  ['fleet.auth-banner-dismissed', 'marveen.auth-banner-dismissed'],
  ['fleet.branch-drift-dismissed.feature/x', 'marveen.branch-drift-dismissed.feature/x'],
]

describe('renamed storage keys', () => {
  it.each(RENAMED)('%s picks up the value stored as %s', async (key, legacy) => {
    const { storageGet } = await storage()
    expect(storageGet(key)).toBeNull()
    store.set(legacy, 'old')
    expect(storageGet(key)).toBe('old')
  })

  it.each(RENAMED)('%s: the new value wins over %s, even when it is empty', async (key, legacy) => {
    const { storageGet } = await storage()
    store.set(legacy, 'old')
    store.set(key, '')
    expect(storageGet(key)).toBe('')
  })

  it.each(RENAMED)('a write to %s leaves no copy under %s', async (key, legacy) => {
    const { storageSet } = await storage()
    store.set(legacy, 'old')
    storageSet(key, 'new')
    expect([...store]).toEqual([[key, 'new']])
  })

  it.each(RENAMED)('removing %s removes %s too', async (key, legacy) => {
    const { storageGet, storageRemove } = await storage()
    store.set(legacy, 'old')
    store.set(key, 'new')
    storageRemove(key)
    expect(store.size).toBe(0)
    expect(storageGet(key)).toBeNull()
  })

  it('a key that was never renamed has no former name', async () => {
    const { legacyStorageKey, storageSet } = await storage()
    expect(legacyStorageKey('cc-theme')).toBeNull()
    store.set('marveen.cc-theme', 'x')
    storageSet('cc-theme', 'dark')
    expect(store.get('marveen.cc-theme')).toBe('x')
  })
})

// A call that goes straight to localStorage on a renamed key would lose the old value (or, for a removal, keep the
// old token alive), so only storage.js may name these keys next to localStorage.
describe('the dashboard sources', () => {
  const web = join(__dirname, '..', '..', 'web')
  const files = ['app.js', ...readdirSync(join(web, 'modules')).filter((f) => f.endsWith('.js')).map((f) => join('modules', f))]
  const direct = /localStorage\.(?:get|set|remove)Item\(\s*(?:['"`](?:fleet|marveen)[.-]|TOKEN_KEY|tokenKey|LS_KEY|SIDEBAR_GROUPS_LS_KEY|AUTH_BANNER_DISMISS_KEY|BRANCH_DRIFT_DISMISS_PREFIX)/

  it('reach a renamed key only through storage.js', () => {
    const offenders = files
      .filter((file) => file !== join('modules', 'storage.js'))
      .filter((file) => direct.test(readFileSync(join(web, file), 'utf-8')))
    expect(offenders).toEqual([])
  })

  it('removes the token through storage.js wherever it is dropped (401, login, logout)', () => {
    const app = readFileSync(join(web, 'app.js'), 'utf-8')
    expect(app.match(/storageRemove\(TOKEN_KEY\)/g)?.length).toBeGreaterThanOrEqual(2)
  })
})
