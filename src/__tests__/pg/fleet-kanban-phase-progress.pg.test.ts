// The phase and the percent of a kanban card through a fleet export and import (S4b), on PostgreSQL. A card that
// goes out with a phase and a percent comes back with the same values; a bundle that carries a value the route would
// refuse imports the card as "not stated" instead of failing the whole import on the column CHECK. Neutral fixtures
// (agent-a, tenant-x). Runs only on the disposable test cluster (scripts/pg-test-cluster.sh).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { exportTableRows, importFleetRows } from '../../db/fleet-transfer.js'
import { clearUnusablePhaseProgress } from '../../web/fleet-transfer.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { asSystem } from '../helpers/as-admin.js'

let db: PgTestDb
const NOW = Math.floor(Date.now() / 1000)

beforeAll(async () => {
  db = await createPgTestDb()
  await bootPgBackend({ url: db.appUrl })
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-x', 'Tenant X', 1) ON CONFLICT DO NOTHING")
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

const phaseOf = async (id: string): Promise<{ phase: string | null; progress: number | null }> => {
  const { rows } = await db.pool.query('SELECT phase, progress FROM kanban_cards WHERE id = $1', [id])
  const row = rows[0] as { phase: string | null; progress: string | number | null }
  return { phase: row.phase, progress: row.progress == null ? null : Number(row.progress) }
}

describe('fleet export and import carry the phase and the percent', () => {
  it('a card exported with a phase and a percent imports back with the same values', async () => {
    await db.pool.query(
      "INSERT INTO kanban_cards (id, title, status, priority, sort_order, created_at, updated_at, tenant_id, phase, progress) VALUES ('ft-1', 'round trip', 'in_progress', 'normal', 0, $1, $1, 'tenant-x', 'gates', 40)",
      [NOW],
    )
    const exported = (await asSystem(() => exportTableRows('kanban_cards'))).find((r) => (r as { id?: unknown }).id === 'ft-1')
    expect(exported).toMatchObject({ phase: 'gates', progress: 40 })

    await db.pool.query("DELETE FROM kanban_cards WHERE id = 'ft-1'")
    expect(await asSystem(() => importFleetRows('kanban_cards', [exported!]))).toBe(1)
    expect(await phaseOf('ft-1')).toEqual({ phase: 'gates', progress: 40 })
  })

  it('a bundle from before the columns existed imports the card with no phase and no percent', async () => {
    expect(await asSystem(() => importFleetRows('kanban_cards', [{
      id: 'ft-old', title: 'old bundle', status: 'planned', priority: 'normal', sort_order: 0, created_at: NOW, updated_at: NOW,
    }]))).toBe(1)
    expect(await phaseOf('ft-old')).toEqual({ phase: null, progress: null })
  })
})

describe('clearUnusablePhaseProgress: a bundle value the route would refuse becomes not stated', () => {
  it('keeps every value the route accepts', () => {
    for (const card of [
      { id: 'k1', phase: 'qa', progress: 100 },
      { id: 'k2', phase: 'plan', progress: 0 },
      { id: 'k3', phase: null, progress: null },
      { id: 'k4' },
    ]) {
      const before = { ...card }
      clearUnusablePhaseProgress(card)
      expect(card).toEqual(before)
    }
  })

  it('nulls an unknown phase, and each percent the route refuses (12.5, "50", 101, -1)', () => {
    for (const bad of [
      { id: 'b1', phase: 'bogus', progress: 10 },
      { id: 'b2', phase: 'QA', progress: 12.5 },
      { id: 'b3', phase: 'dev', progress: '50' },
      { id: 'b4', phase: 'dev', progress: 101 },
      { id: 'b5', phase: 'dev', progress: -1 },
    ]) {
      clearUnusablePhaseProgress(bad)
      if (bad.id === 'b1' || bad.id === 'b2') expect(bad.phase).toBeNull()
      else expect(bad.phase).toBe('dev')
      if (bad.id === 'b1') expect(bad.progress).toBe(10)
      else expect(bad.progress).toBeNull()
    }
  })

  it('a card with a refused value still imports (the CHECK is never hit), with the value as not stated', async () => {
    const card: { id: string; phase?: unknown; progress?: unknown } & Record<string, unknown> = {
      id: 'ft-bad', title: 'bad metadata', status: 'planned', priority: 'normal', sort_order: 0, created_at: NOW, updated_at: NOW,
      phase: 'bogus', progress: 101,
    }
    clearUnusablePhaseProgress(card)
    expect(await asSystem(() => importFleetRows('kanban_cards', [card]))).toBe(1)
    expect(await phaseOf('ft-bad')).toEqual({ phase: null, progress: null })
  })
})
