import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as dbMod from '../db.js'
import { migrateCostBudgetsFromFileAsync } from '../db/cost-budgets.js'
import { useTestDb } from './helpers/with-test-db.js'

// PostgreSQL only (PORTED). Every test starts on a fresh PostgreSQL clone (useTestDb). The file import reads a throwaway
// costops-config.json in a per-test temp directory, passed to migrateCostBudgetsFromFileAsync: the store's own file is
// never touched. (The SQLite-side sync importer is a no-op on PostgreSQL; db-cost-budgets-file-import.test.ts covers the
// same import on the async path too.)
useTestDb()

let storeDir: string

beforeEach(() => {
  storeDir = mkdtempSync(join(tmpdir(), 'db-cost-budgets-test-'))
})

afterEach(() => {
  rmSync(storeDir, { recursive: true, force: true })
})

function costopsPath(): string {
  return join(storeDir, 'costops-config.json')
}

describe('listCostBudgets / replaceCostBudgets', () => {
  it('returns an empty array when nothing was ever set', async () => {
    expect(await dbMod.listCostBudgets('default')).toEqual([])
  })

  it('replaceCostBudgets persists a full set, readable via listCostBudgets', async () => {
    await dbMod.replaceCostBudgets('default', [
      { id: 'a', name: 'A', scope: 'global', amount: 100, currency: 'HUF', warning_threshold: 0.8, hard_threshold: 1.0, block_on_hard: false },
      { id: 'b', name: 'B', scope: 'agent', scope_ref: 'agent-x', amount: 200, currency: 'HUF', warning_threshold: 0.5, hard_threshold: 0.9, block_on_hard: true },
    ])
    const rows = await dbMod.listCostBudgets('default')
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.id === 'b')).toMatchObject({ scope: 'agent', scope_ref: 'agent-x', block_on_hard: true })
  })

  it('is a whole-value replace: a budget dropped from the new set disappears, not just left un-upserted', async () => {
    await dbMod.replaceCostBudgets('default', [
      { id: 'a', amount: 100 },
      { id: 'b', amount: 200 },
    ])
    await dbMod.replaceCostBudgets('default', [{ id: 'a', amount: 999 }])
    const rows = await dbMod.listCostBudgets('default')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'a', amount: 999 })
  })

  it('scopes reads/writes by tenant_id', async () => {
    await dbMod.replaceCostBudgets('default', [{ id: 'a', amount: 100 }])
    await dbMod.replaceCostBudgets('other-tenant', [{ id: 'a', amount: 500 }])
    expect((await dbMod.listCostBudgets('default'))[0].amount).toBe(100)
    expect((await dbMod.listCostBudgets('other-tenant'))[0].amount).toBe(500)
  })
})

describe('migrateCostBudgetsFromFileAsync', () => {
  it('returns 0 and writes nothing when the file does not exist', async () => {
    expect(await migrateCostBudgetsFromFileAsync(costopsPath())).toBe(0)
    expect(await dbMod.listCostBudgets('default')).toEqual([])
  })

  it('backfills every budget from an existing file with source tenant=default', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(costopsPath(), JSON.stringify({
      version: 1, currency: 'HUF', fixed_costs: [],
      budgets: [
        { id: 'global-monthly', name: 'Global', scope: 'global', amount: 5_000_000 },
        { id: 'agent-budget', scope: 'agent', scope_ref: 'agent-x', amount: 1000, block_on_hard: true },
      ],
    }))

    const migrated = await migrateCostBudgetsFromFileAsync(costopsPath())

    expect(migrated).toBe(2)
    const rows = await dbMod.listCostBudgets('default')
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.id === 'agent-budget')).toMatchObject({ scope_ref: 'agent-x', block_on_hard: true })
  })

  it('is idempotent: a second run does not overwrite an operator-set row', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(costopsPath(), JSON.stringify({
      version: 1, currency: 'HUF', fixed_costs: [],
      budgets: [{ id: 'global-monthly', amount: 100 }],
    }))
    await migrateCostBudgetsFromFileAsync(costopsPath())

    await dbMod.replaceCostBudgets('default', [{ id: 'global-monthly', amount: 999 }])
    const secondRun = await migrateCostBudgetsFromFileAsync(costopsPath())

    expect(secondRun).toBe(0)
    expect((await dbMod.listCostBudgets('default'))[0].amount).toBe(999)
  })

  it('skips a corrupt JSON file without throwing', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(costopsPath(), 'not valid json')
    expect(await migrateCostBudgetsFromFileAsync(costopsPath())).toBe(0)
    expect(await dbMod.listCostBudgets('default')).toEqual([])
  })

  it('skips a budgets entry with a missing id or invalid amount, keeps the rest', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(costopsPath(), JSON.stringify({
      version: 1, currency: 'HUF', fixed_costs: [],
      budgets: [
        { amount: 100 },
        { id: 'bad-amount', amount: -5 },
        { id: 'ok', amount: 50 },
      ],
    }))
    expect(await migrateCostBudgetsFromFileAsync(costopsPath())).toBe(1)
    expect(await dbMod.listCostBudgets('default')).toHaveLength(1)
  })

  it('returns 0 when the file has no budgets array (version/currency/fixed_costs only)', async () => {
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(costopsPath(), JSON.stringify({ version: 1, currency: 'HUF', fixed_costs: [] }))
    expect(await migrateCostBudgetsFromFileAsync(costopsPath())).toBe(0)
  })
})
