import { describe, it, expect } from 'vitest'
import * as dbMod from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// PostgreSQL only (PORTED). Every test starts on a fresh PostgreSQL clone (useTestDb). The seeded categories come from the
// baseline seed block of src/migrations-pg/0001_baseline.sql (INSERT ... ON CONFLICT DO NOTHING, generated from the SQLite
// chain, whose migration 0053 holds the same rows). The module is
// imported once: the backend `dbx` points at is chosen by the harness, not by a module reset.
useTestDb()

describe('autonomy_categories read/write helpers', () => {
  it('returns undefined for a key that was never set', async () => {
    expect(await dbMod.getAutonomyCategory('nope')).toBeUndefined()
  })

  it('listAutonomyCategories starts pre-seeded with the 15 default categories (migration 0053)', async () => {
    expect(await dbMod.listAutonomyCategories()).toHaveLength(15)
  })

  it('upsertAutonomyCategory inserts a new row', async () => {
    await dbMod.upsertAutonomyCategory({
      key: 'deploy_retry', label: 'Deploy retry', level: 2, locked: 0, max_level: 3,
      timeout_minutes: null, updated_by: 'db',
    })
    const row = await dbMod.getAutonomyCategory('deploy_retry')
    expect(row?.label).toBe('Deploy retry')
    expect(row?.level).toBe(2)
    expect(row?.locked).toBe(0)
    expect(row?.updated_at).toBeGreaterThan(0)
  })

  it('upsertAutonomyCategory upserts: a second call updates the row in place, no duplicate', async () => {
    await dbMod.upsertAutonomyCategory({ key: 'x', label: 'X', level: 1, locked: 0, max_level: 3, timeout_minutes: null, updated_by: 'db' })
    await dbMod.upsertAutonomyCategory({ key: 'x', label: 'X updated', level: 2, locked: 0, max_level: 3, timeout_minutes: 30, updated_by: 'db' })
    expect((await dbMod.listAutonomyCategories()).filter(r => r.key === 'x')).toHaveLength(1)
    const row = (await dbMod.getAutonomyCategory('x'))!
    expect(row.label).toBe('X updated')
    expect(row.level).toBe(2)
    expect(row.timeout_minutes).toBe(30)
  })

  it('setAutonomyCategoryLevel updates level and updated_by, leaves other fields untouched', async () => {
    await dbMod.upsertAutonomyCategory({ key: 'y', label: 'Y', level: 1, locked: 0, max_level: 3, timeout_minutes: null, updated_by: 'system' })
    await dbMod.setAutonomyCategoryLevel('y', 3, 'dashboard')
    const row = (await dbMod.getAutonomyCategory('y'))!
    expect(row.level).toBe(3)
    expect(row.updated_by).toBe('dashboard')
    expect(row.label).toBe('Y')
  })

  it('setAutonomyCategoryTimeout sets and clears timeout_minutes, leaves level and label untouched', async () => {
    await dbMod.upsertAutonomyCategory({ key: 'tm', label: 'TM', level: 2, locked: 0, max_level: 3, timeout_minutes: 60, updated_by: 'system' })
    await dbMod.setAutonomyCategoryTimeout('tm', 240, 'dashboard')
    expect(await dbMod.getAutonomyCategory('tm')).toMatchObject({ timeout_minutes: 240, level: 2, label: 'TM', updated_by: 'dashboard' })
    await dbMod.setAutonomyCategoryTimeout('tm', null, 'dashboard')
    expect((await dbMod.getAutonomyCategory('tm'))!.timeout_minutes).toBeNull()
  })

  it('listAutonomyCategories returns rows ordered by key', async () => {
    await dbMod.upsertAutonomyCategory({ key: 'zz_key', label: 'ZZ', level: 1, locked: 0, max_level: 3, timeout_minutes: null, updated_by: 'db' })
    await dbMod.upsertAutonomyCategory({ key: 'aa_key', label: 'AA', level: 1, locked: 0, max_level: 3, timeout_minutes: null, updated_by: 'db' })
    const keys = (await dbMod.listAutonomyCategories()).map(r => r.key)
    expect(keys[0]).toBe('aa_key')
    expect(keys[keys.length - 1]).toBe('zz_key')
    expect(keys).toEqual([...keys].sort())
  })
})

// The 15 default categories come from the baseline seed of the fresh schema (which inserts them once and is never re-run). The cell that re-ran the SQLite seed file by hand (INSERT OR IGNORE) is gone with
// the SQLite migration block; the PostgreSQL baseline has no such guard to test.
describe('migration 0053: hardcoded default category seed', () => {
  it('seeds exactly 15 categories on a fresh database', async () => {
    expect(await dbMod.listAutonomyCategories()).toHaveLength(15)
  })

  it('seeds known categories with the expected level/locked/max_level', async () => {
    const email = (await dbMod.getAutonomyCategory('email_send'))!
    expect(email.label).toBe('Email küldés / válasz')
    expect(email.level).toBe(2)
    expect(email.locked).toBe(0)
    expect(email.max_level).toBe(2)
    expect(email.updated_by).toBe('seed_migration')

    const payment = (await dbMod.getAutonomyCategory('payment'))!
    expect(payment.level).toBe(1)
    expect(payment.locked).toBe(1)
    expect(payment.max_level).toBe(1)
  })
})
