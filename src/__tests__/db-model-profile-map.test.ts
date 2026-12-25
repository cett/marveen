import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as dbMod from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// PostgreSQL only (PORTED). Every test starts on a fresh PostgreSQL clone (useTestDb), which also loads the
// model_profile_map cache for that clone: the synchronous reads (listModelProfileMap, getModelProfileMapEntry) read it.
// The module is imported once: the backend `dbx` points at is chosen by the harness, not by a module reset, and the
// STORE_DIR of the SQLite run is not needed (there is no database file).
const { dbx } = useTestDb()

describe('model_profile_map read/write helpers', () => {
  it('returns undefined for a profile id that was never set', () => {
    expect(dbMod.getModelProfileMapEntry('nope')).toBeUndefined()
  })

  it('listModelProfileMap starts pre-seeded with the 4 default profiles (migration 0054)', () => {
    expect(dbMod.listModelProfileMap()).toHaveLength(4)
  })

  it('upsertModelProfileMapEntry inserts a new row', async () => {
    await dbMod.upsertModelProfileMapEntry({
      profile_id: 'build_strong', model_id: 'claude-sonnet-5', updated_by: 'db',
    })
    const row = dbMod.getModelProfileMapEntry('build_strong')
    expect(row?.model_id).toBe('claude-sonnet-5')
    expect(row?.updated_at).toBeGreaterThan(0)
  })

  it('upsertModelProfileMapEntry upserts: a second call updates the row in place, no duplicate', async () => {
    await dbMod.upsertModelProfileMapEntry({ profile_id: 'routine_lowcost', model_id: 'model-a', updated_by: 'db' })
    await dbMod.upsertModelProfileMapEntry({ profile_id: 'routine_lowcost', model_id: 'model-b', updated_by: 'db' })
    expect(dbMod.listModelProfileMap().filter(r => r.profile_id === 'routine_lowcost')).toHaveLength(1)
    expect(dbMod.getModelProfileMapEntry('routine_lowcost')?.model_id).toBe('model-b')
  })

  it('setModelProfileMapEntry updates model_id and updated_by', async () => {
    await dbMod.setModelProfileMapEntry('analysis_efficient', 'new-model', 'dashboard')
    const row = dbMod.getModelProfileMapEntry('analysis_efficient')!
    expect(row.model_id).toBe('new-model')
    expect(row.updated_by).toBe('dashboard')
  })

  it('listModelProfileMap returns rows ordered by profile_id', () => {
    const keys = dbMod.listModelProfileMap().map(r => r.profile_id)
    expect(keys).toEqual([...keys].sort())
  })
})

// Migration 0054 (SQLite) and the PostgreSQL baseline hardcode the 4 default profiles directly in SQL (no
// app-side JSON-file seed exists for this table -- unlike autonomy_categories, there was never a JSON-seed
// transitional step to retire).
describe('migration 0054: hardcoded default profile seed', () => {
  it('seeds exactly 4 profiles on a fresh database', () => {
    expect(dbMod.listModelProfileMap()).toHaveLength(4)
  })

  it('seeds the expected profile ids with the expected model ids', () => {
    expect(dbMod.getModelProfileMapEntry('premium_reasoning')?.model_id).toBe('claude-opus-5')
    expect(dbMod.getModelProfileMapEntry('build_strong')?.model_id).toBe('claude-sonnet-5')
    expect(dbMod.getModelProfileMapEntry('analysis_efficient')?.model_id).toBe('deepseek-v4-pro')
    expect(dbMod.getModelProfileMapEntry('routine_lowcost')?.model_id).toBe('deepseek-v4-pro')
    expect(dbMod.getModelProfileMapEntry('build_strong')?.updated_by).toBe('seed_migration')
  })

  it('the seed statement itself is a no-op for keys that already exist (ON CONFLICT DO NOTHING guard)', async () => {
    // The seed is one statement of the PostgreSQL baseline (src/migrations-pg/0001_baseline.sql). It is cut out of the
    // baseline text by its table name, so the test runs the same statement the database was built from. Running it
    // again must leave an operator-edited row alone: the row is in the database, not only in the cache.
    await dbMod.setModelProfileMapEntry('build_strong', 'operator-edited-model', 'dashboard')
    const before = dbMod.listModelProfileMap()

    const here = dirname(fileURLToPath(import.meta.url))
    const baseline = readFileSync(join(here, '../migrations-pg/0001_baseline.sql'), 'utf-8')
    const seed = /INSERT INTO model_profile_map[\s\S]*?ON CONFLICT DO NOTHING;/.exec(baseline)?.[0]
    expect(seed).toBeDefined()
    await dbx.exec(seed!)

    const rows = await dbx.all(
      'SELECT profile_id, model_id, updated_by FROM model_profile_map ORDER BY profile_id',
    ) as { profile_id: string; model_id: string; updated_by: string }[]
    expect(rows).toHaveLength(4)
    expect(rows.find(r => r.profile_id === 'build_strong')).toEqual({
      profile_id: 'build_strong', model_id: 'operator-edited-model', updated_by: 'dashboard',
    })
    expect(dbMod.listModelProfileMap()).toEqual(before)
    expect(dbMod.getModelProfileMapEntry('build_strong')?.model_id).toBe('operator-edited-model')
    expect(dbMod.getModelProfileMapEntry('build_strong')?.updated_by).toBe('dashboard')
  })
})
