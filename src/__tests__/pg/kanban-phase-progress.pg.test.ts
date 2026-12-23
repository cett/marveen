// The phase and the percent of a kanban card on PostgreSQL (S4b, migration 0015). The columns exist with the types the code
// expects (text, integer: the driver returns integer as a number), a card written before the migration has no value
// (no backfill), the CHECK constraints refuse what the route refuses, and a valid value comes back as it was written.
// Neutral fixtures (agent-a, tenant-x). Runs only on the disposable test cluster (scripts/pg-test-cluster.sh).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb
const NOW = Math.floor(Date.now() / 1000)

beforeAll(async () => {
  db = await createPgTestDb()
  await bootPgBackend({ url: db.appUrl })
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1) ON CONFLICT DO NOTHING")
  // a card with no phase and no percent, as every card is after the migration (no backfill)
  await db.pool.query(
    "INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('pp-old', 'old card', 'planned', 'normal', $1, $1, 'tenant-x')",
    [NOW],
  )
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

const insert = (id: string, phase: unknown, progress: unknown) =>
  db.pool.query(
    "INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id, phase, progress) VALUES ($1, $1, 'planned', 'normal', $2, $2, 'tenant-x', $3, $4)",
    [id, NOW, phase, progress],
  )

describe('kanban_cards phase and progress on PostgreSQL', () => {
  it('the columns exist: phase is text, progress is integer', async () => {
    const r = await db.pool.query(
      "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'kanban_cards' AND column_name IN ('phase', 'progress') ORDER BY column_name",
    )
    expect(r.rows).toEqual([
      { column_name: 'phase', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'progress', data_type: 'integer', is_nullable: 'YES' },
    ])
  })

  it('a card from before the migration reads null, not a default', async () => {
    const r = await db.pool.query("SELECT phase, progress FROM kanban_cards WHERE id = 'pp-old'")
    expect(r.rows[0]).toEqual({ phase: null, progress: null })
  })

  it('every allowed phase and the percents 0, 50 and 100 are written and come back as they were', async () => {
    const phases = ['plan', 'dev', 'gates', 'ci', 'review', 'qa', 'merge', 'measure']
    for (const [i, phase] of phases.entries()) await insert(`pp-ok-${i}`, phase, i === 0 ? 0 : i === 1 ? 100 : 50)
    const r = await db.pool.query("SELECT phase, progress FROM kanban_cards WHERE id LIKE 'pp-ok-%' ORDER BY id")
    expect(r.rows.map((x) => x.phase).sort()).toEqual([...phases].sort())
    const pcts = (await db.pool.query("SELECT progress FROM kanban_cards WHERE id LIKE 'pp-ok-%'")).rows.map((x) => x.progress)
    expect(pcts.every((p) => typeof p === 'number')).toBe(true)
    expect(pcts).toContain(0)
    expect(pcts).toContain(100)
  })

  it.each([
    ['an unknown phase', 'xyz', 50],
    ['an empty phase', '', 50],
    ['a phase in capitals', 'DEV', 50],
    ['a percent above 100', 'dev', 101],
    ['a negative percent', 'dev', -1],
  ])('the CHECK refuses %s at the database too', async (_label, phase, progress) => {
    await expect(insert(`pp-bad-${Math.random().toString(36).slice(2, 8)}`, phase, progress)).rejects.toMatchObject({ code: '23514' })
  })

  it('an explicit null is allowed for both columns', async () => {
    await insert('pp-null', null, null)
    const r = await db.pool.query("SELECT phase, progress FROM kanban_cards WHERE id = 'pp-null'")
    expect(r.rows[0]).toEqual({ phase: null, progress: null })
  })
})
