import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { existsSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getSystemConfig } from '../db.js'
import { getEffectiveSettingValue, setOverride } from '../settings-store.js'
import { useTestDb } from './helpers/with-test-db.js'

// STORE_DIR is a module-level const in config.ts, read once from MARVEEN_STORE_DIR at import time. The store directory
// is a throwaway one, set before the static imports above run (vi.hoisted): the legacy-file cells write into it, and
// the code under test must never touch it.
const storeDir = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  const dir: string = mkdtempSync(join(tmpdir(), 'settings-store-test-'))
  process.env['MARVEEN_STORE_DIR'] = dir
  return dir
})

// Every test starts on a fresh database (useTestDb): the system_config rows of one test never reach the next one.
useTestDb()

beforeEach(() => {
  // Each cell creates its own legacy file if it needs one; none may survive into the next cell.
  rmSync(legacyOverridesPath(), { force: true })
})

afterAll(() => {
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(storeDir, { recursive: true, force: true })
})

// S8B retired config-overrides.json entirely -- there is no OVERRIDES_PATH
// export anymore. This local path is only used to prove a legacy file, if one
// happens to still be on disk, is now IGNORED (the intentional behaviour
// change that step introduced).
function legacyOverridesPath(): string {
  return join(storeDir, 'config-overrides.json')
}

describe('settings-store', () => {
  it('falls back to the registry default when no DB and no .env value exist', () => {
    expect(getEffectiveSettingValue('KANBAN_WIP_WARN_PCT')).toBe(80)
    expect(getEffectiveSettingValue('KANBAN_WIP_OK_COLOR')).toBe('#6b7280')
  })

  it('throws for a key not in the registry', () => {
    expect(() => getEffectiveSettingValue('NOT_A_REAL_KEY')).toThrow()
  })

  it('persists a valid override and resolves it ahead of the default', async () => {
    const result = await setOverride('KANBAN_WIP_WARN_PCT', 42)
    expect(result.ok).toBe(true)
    expect(getEffectiveSettingValue('KANBAN_WIP_WARN_PCT')).toBe(42)
  })

  it('writes ONLY to system_config -- config-overrides.json is never touched', async () => {
    await setOverride('KANBAN_WIP_OK_COLOR', '#112233')

    expect(existsSync(legacyOverridesPath())).toBe(false)

    const row = getSystemConfig('KANBAN_WIP_OK_COLOR')
    expect(row?.value).toBe('#112233')
    expect(row?.source).toBe('db')
  })

  // S8B intentional behaviour change: a key that only ever lived in
  // config-overrides.json (never migrated into system_config) no longer
  // resolves to the JSON value -- it now falls straight through to the
  // registry default, because the JSON-cache read layer is gone.
  it('a legacy config-overrides.json value with no matching DB row is NO LONGER read -- falls to the registry default', () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(legacyOverridesPath(), JSON.stringify({ KANBAN_WIP_OK_COLOR: '#legacy1' }))

    expect(getSystemConfig('KANBAN_WIP_OK_COLOR')).toBeUndefined()
    expect(getEffectiveSettingValue('KANBAN_WIP_OK_COLOR')).toBe('#6b7280')
  })

  it('a DB value resolves correctly even while an unrelated legacy config-overrides.json file exists on disk', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(legacyOverridesPath(), JSON.stringify({ KANBAN_WIP_OK_COLOR: '#111111' }))

    await setOverride('KANBAN_WIP_OK_COLOR', '#222222')

    expect(getEffectiveSettingValue('KANBAN_WIP_OK_COLOR')).toBe('#222222')
  })

  it('rejects an invalid value and does not change the effective value', async () => {
    await setOverride('KANBAN_WIP_WARN_PCT', 50) // baseline valid override
    const result = await setOverride('KANBAN_WIP_WARN_PCT', 0) // 0 disallowed (min: 1)
    expect(result.ok).toBe(false)
    // rollback: the earlier valid override must still be in effect, not 0
    // and not silently reset to the registry default either.
    expect(getEffectiveSettingValue('KANBAN_WIP_WARN_PCT')).toBe(50)
  })

  it('rejects an unknown key without writing to system_config', async () => {
    const result = await setOverride('NOT_A_REAL_KEY', 'x')
    expect(result.ok).toBe(false)
    expect(getSystemConfig('NOT_A_REAL_KEY')).toBeUndefined()
  })

  it('setOverride does not write to config-overrides.json even when an unrelated legacy file exists', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(legacyOverridesPath(), JSON.stringify({ KANBAN_WIP_WARN_PCT: 33 }))

    await setOverride('KANBAN_WIP_OK_COLOR', '#abcdef')

    const onDisk = JSON.parse(readFileSync(legacyOverridesPath(), 'utf-8'))
    expect(onDisk).toEqual({ KANBAN_WIP_WARN_PCT: 33 })
  })
})
