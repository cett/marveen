import { describe, it, expect } from 'vitest'
import { getSystemConfig, listSystemConfig, setSystemConfig } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// The system_config read/write helpers, on both engines.
//
// The JSON-file migrations (config-overrides.json, and the three group-5 state files) are SQLite-only boot twins: on
// PostgreSQL they return 0 and write nothing. That PostgreSQL answer is measured by pg/sqlite-only-importers-pg.pg.test.ts
// ('the number and boolean importers return 0 or false'). Their SQLite branch (copy, idempotence, malformed files) was
// measured only on SQLite and is not ported: the SQLite cells of the migrate describes are removed with this port.

useTestDb()

describe('system_config read/write helpers', () => {
  it('returns undefined for a key that was never set', () => {
    expect(getSystemConfig('NOPE')).toBeUndefined()
  })

  it('setSystemConfig inserts a row with the default source', async () => {
    await setSystemConfig('OLLAMA_URL', 'http://box:11434')
    const row = getSystemConfig('OLLAMA_URL')
    expect(row?.value).toBe('http://box:11434')
    expect(row?.source).toBe('db')
    expect(row?.updated_at).toBeGreaterThan(0)
  })

  it('setSystemConfig upserts: a second call updates value/updated_at in place', async () => {
    await setSystemConfig('OLLAMA_URL', 'http://first:11434')
    const first = getSystemConfig('OLLAMA_URL')!
    await setSystemConfig('OLLAMA_URL', 'http://second:11434')
    const second = getSystemConfig('OLLAMA_URL')!
    expect(second.value).toBe('http://second:11434')
    expect(listSystemConfig().filter(r => r.key === 'OLLAMA_URL')).toHaveLength(1)
    expect(second.updated_at).toBeGreaterThanOrEqual(first.updated_at)
  })

  it('setSystemConfig accepts an explicit source', async () => {
    await setSystemConfig('DASHBOARD_PUBLIC_URL', 'https://box.example', 'migrated_from_json')
    expect(getSystemConfig('DASHBOARD_PUBLIC_URL')?.source).toBe('migrated_from_json')
  })

  it('listSystemConfig returns all rows ordered by key', async () => {
    await setSystemConfig('B_KEY', '2')
    await setSystemConfig('A_KEY', '1')
    // schedule_last_tick_ms is baked into migration 0057's own seed, present in every fresh DB regardless of
    // this test's writes. The inert-settings purge marker (settings_inert_purge_v1) is written by the SQLite boot only: on
    // PostgreSQL the purge runs from its own path, measured by pg/inert-settings-purge.pg.test.ts, and the boot writes no marker.
    expect(listSystemConfig().map(r => r.key)).toEqual(['A_KEY', 'B_KEY', 'schedule_last_tick_ms'])
  })
})
