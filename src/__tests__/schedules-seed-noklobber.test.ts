/**
 * Verifies INSERT OR IGNORE semantics of seedScheduleIfAbsent:
 * re-seeding must NOT overwrite a row that was hand-edited in the DB.
 */
import { describe, it, expect } from 'vitest'
import { useTestDb } from './helpers/with-test-db.js'
import { seedScheduleIfAbsent, getScheduleFromDb } from '../db.js'

useTestDb()

describe('seedScheduleIfAbsent INSERT OR IGNORE', () => {
  const id = 'test-seed-noklobber'

  const baseOpts = {
    prompt: 'original prompt',
    description: 'original description',
    schedule: '0 9 * * *',
    agent: 'agent-a',
    type: 'task' as const,
    enabled: true,
    tenant_id: null,
    skip_if_busy: false,
    force_send: false,
    target_session: null,
    command: null,
    timeout_ms: null,
    fail_threshold: null,
    pre_check: null,
    catch_up_max_age_minutes: null,
    stuck_after_minutes: null,
    requires: null,
  }

  it('inserts the row on first call and returns true', async () => {
    const inserted = await seedScheduleIfAbsent(id, baseOpts)
    expect(inserted).toBe(true)
    const row = await getScheduleFromDb(id)
    expect(row).not.toBeNull()
    expect(row!.prompt).toBe('original prompt')
  })

  // every cell has its own database: the two cells below build the state they look at
  it('second call with different data returns false (no insert)', async () => {
    expect(await seedScheduleIfAbsent(id, baseOpts)).toBe(true)
    const inserted = await seedScheduleIfAbsent(id, { ...baseOpts, prompt: 'overwrite attempt' })
    expect(inserted).toBe(false)
  })

  it('row still contains original data after second call', async () => {
    await seedScheduleIfAbsent(id, baseOpts)
    await seedScheduleIfAbsent(id, { ...baseOpts, prompt: 'overwrite attempt', description: 'overwrite attempt' })
    const row = await getScheduleFromDb(id)
    expect(row).not.toBeNull()
    expect(row!.prompt).toBe('original prompt')
    expect(row!.description).toBe('original description')
  })
})
