import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { TMP_ROOT, STORE_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'budget-alert-test-'))
  mkdirSync(join(root, 'store'), { recursive: true })
  return { TMP_ROOT: root, STORE_DIR: join(root, 'store') }
})

vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: STORE_DIR }))
vi.mock('../config.js', () => ({ PROJECT_ROOT: TMP_ROOT, STORE_DIR, DB_FILENAME: 'claudeclaw.db' }))

// The alert goes through deliverToChannel: true = the channel confirmed it (the cooldown is set), false = it did not arrive.
const { mockNotifyChannel } = vi.hoisted(() => ({ mockNotifyChannel: vi.fn().mockResolvedValue(true) }))
vi.mock('../notify.js', () => ({ deliverToChannel: mockNotifyChannel, notifyChannel: vi.fn() }))

import { evaluateBudgets, type BudgetStatus } from '../costops/budget-alert.js'
import { runBudgetAlertCheck } from '../costops/budget-alert-runner.js'
import type { CostOpsConfig, BudgetEntry } from '../costops/config.js'
import { replaceCostBudgets } from '../db/cost-budgets.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const COSTOPS_CONFIG_PATH = join(STORE_DIR, 'costops-config.json')
const STATE_PATH = join(STORE_DIR, 'budget-alert-state.json')

// 2026-09-10T12:00:00 local time -- comfortably inside "2026-09".
const NOW_MS = new Date('2026-09-10T12:00:00').getTime()
const NOW_SEC = Math.floor(NOW_MS / 1000)

function budget(overrides: Partial<BudgetEntry> = {}): BudgetEntry {
  return {
    id: 'global-monthly',
    name: 'Global monthly',
    scope: 'global',
    amount: 1000,
    warning_threshold: 0.8,
    hard_threshold: 1.0,
    ...overrides,
  }
}

function config(budgets: BudgetEntry[]): CostOpsConfig {
  return { version: 1, currency: 'HUF', fixed_costs: [], budgets }
}

async function insertRawUsage(agent: string, timestampSec: number, tokens: Partial<{
  input_tokens: number; output_tokens: number; cache_read_tokens: number
  cache_creation_tokens: number; thinking_tokens: number; tenant_id: string
}>): Promise<void> {
  const tenant_id = tokens.tenant_id ?? 'default'
  await dbx.run(`
    INSERT INTO token_usage
      (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, thinking_tokens, model, tenant_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'test-model', ?)
  `,
    agent,
    `sess-${agent}-${tenant_id}-${timestampSec}`,
    timestampSec,
    tokens.input_tokens ?? 0,
    tokens.output_tokens ?? 0,
    tokens.cache_read_tokens ?? 0,
    tokens.cache_creation_tokens ?? 0,
    tokens.thinking_tokens ?? 0,
    tenant_id,
  )
}

async function insertMonthlyRollup(month: string, agent: string, tokens: Partial<{
  input_tokens: number; output_tokens: number; cache_read_tokens: number
  cache_creation_tokens: number; thinking_tokens: number; tenant_id: string
}>): Promise<void> {
  await dbx.run(`
    INSERT INTO token_usage_monthly
      (month, agent, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, thinking_tokens, session_count, row_count, tenant_id)
    VALUES (?, ?, 'test-model', ?, ?, ?, ?, ?, 1, 1, ?)
  `,
    month,
    agent,
    tokens.input_tokens ?? 0,
    tokens.output_tokens ?? 0,
    tokens.cache_read_tokens ?? 0,
    tokens.cache_creation_tokens ?? 0,
    tokens.thinking_tokens ?? 0,
    tokens.tenant_id ?? 'default',
  )
}

beforeEach(() => {
  process.env.NODE_ENV = 'test'
  mockNotifyChannel.mockClear()
  try { rmSync(COSTOPS_CONFIG_PATH) } catch { /* fine */ }
  try { rmSync(STATE_PATH) } catch { /* fine */ }
})

afterAll(() => rmSync(TMP_ROOT, { recursive: true, force: true }))

describe('evaluateBudgets', () => {
  it('reports ok when spend is well under the warning threshold', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 100, output_tokens: 50 })
    const [status] = await evaluateBudgets(config([budget({ amount: 1000 })]), NOW_MS)
    expect(status.spent).toBe(150)
    expect(status.ratio).toBeCloseTo(0.15)
    expect(status.level).toBe('ok')
    expect(status.blocked).toBe(false)
  })

  it('sums BOTH raw token_usage and rolled-up token_usage_monthly for the current month (no double count)', async () => {
    // Half the month already aggregated (as pruneTokenUsage would do if
    // retention were shorter), half still raw -- both must count.
    await insertMonthlyRollup('2026-09', 'agent-a', { input_tokens: 300, output_tokens: 100 })
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 200, output_tokens: 50 })
    const [status] = await evaluateBudgets(config([budget({ amount: 1000 })]), NOW_MS)
    expect(status.spent).toBe(300 + 100 + 200 + 50)
  })

  it('ignores usage from other months', async () => {
    const augustSec = Math.floor(new Date('2026-08-15T12:00:00').getTime() / 1000)
    await insertRawUsage('agent-a', augustSec, { input_tokens: 900, output_tokens: 900 })
    await insertMonthlyRollup('2026-08', 'agent-a', { input_tokens: 700, output_tokens: 700 })
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 10, output_tokens: 10 })
    const [status] = await evaluateBudgets(config([budget({ amount: 1000 })]), NOW_MS)
    expect(status.spent).toBe(20)
  })

  it('reaches warning level at the configured threshold', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 850 })
    const [status] = await evaluateBudgets(config([budget({ amount: 1000, warning_threshold: 0.8, hard_threshold: 1.0 })]), NOW_MS)
    expect(status.level).toBe('warning')
  })

  it('reaches hard level once spend meets the hard threshold', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    const [status] = await evaluateBudgets(config([budget({ amount: 1000, hard_threshold: 1.0 })]), NOW_MS)
    expect(status.level).toBe('hard')
  })

  it('marks blocked only when hard level AND block_on_hard is set', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    const [withFlag] = await evaluateBudgets(config([budget({ amount: 1000, block_on_hard: true })]), NOW_MS)
    expect(withFlag.level).toBe('hard')
    expect(withFlag.blocked).toBe(true)

    const [withoutFlag] = await evaluateBudgets(config([budget({ amount: 1000, block_on_hard: false })]), NOW_MS)
    expect(withoutFlag.blocked).toBe(false)
  })

  it('scopes to a single agent when scope is "agent"', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 100 })
    await insertRawUsage('agent-b', NOW_SEC, { input_tokens: 900 })
    await insertMonthlyRollup('2026-09', 'agent-b', { input_tokens: 500 })
    const [status] = await evaluateBudgets(config([budget({ id: 'agent-a-monthly', scope: 'agent', scope_ref: 'agent-a', amount: 1000 })]),
      NOW_MS,
    )
    expect(status.spent).toBe(100)
  })

  it('scopes to a single tenant when scope is "tenant" (other tenants excluded)', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 100, tenant_id: 'acme' })
    await insertRawUsage('agent-b', NOW_SEC, { input_tokens: 900, tenant_id: 'other-tenant' })
    await insertMonthlyRollup('2026-09', 'agent-b', { input_tokens: 500, tenant_id: 'other-tenant' })
    const [status] = await evaluateBudgets(config([budget({ id: 'acme-monthly', scope: 'tenant', scope_ref: 'acme', amount: 1000 })]),
      NOW_MS,
    )
    expect(status.spent).toBe(100)
  })

  it('fails open (ok, spent 0) for a tenant-scope budget missing scope_ref', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 5000, tenant_id: 'acme' })
    const [status] = await evaluateBudgets(config([budget({ scope: 'tenant', amount: 1000 })]), NOW_MS)
    expect(status.level).toBe('ok')
    expect(status.spent).toBe(0)
  })

  it('fails open (ok, spent 0) for an agent-scope budget missing scope_ref', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 5000 })
    const [status] = await evaluateBudgets(config([budget({ scope: 'agent', amount: 1000 })]), NOW_MS)
    expect(status.level).toBe('ok')
    expect(status.spent).toBe(0)
  })

  it('fails open for scopes with no token-volume equivalent (source/provider/product)', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 5000 })
    for (const scope of ['source', 'provider', 'product'] as const) {
      const [status] = await evaluateBudgets(config([budget({ scope, amount: 1000 })]), NOW_MS)
      expect(status.level).toBe('ok')
    }
  })

  it('fails open for a zero/unset amount instead of dividing by zero', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 5000 })
    const [status] = await evaluateBudgets(config([budget({ amount: 0 })]), NOW_MS)
    expect(status.level).toBe('ok')
    expect(Number.isFinite(status.ratio)).toBe(true)
  })

  it('returns ok with no usage at all (empty tables)', async () => {
    const [status] = await evaluateBudgets(config([budget({ amount: 1000 })]), NOW_MS)
    expect(status).toMatchObject({ spent: 0, ratio: 0, level: 'ok', blocked: false })
  })
})

describe('runBudgetAlertCheck: the cooldown follows the delivery', () => {
  async function writeConfig(budgets: BudgetEntry[]): Promise<void> {
    await replaceCostBudgets('default', budgets)
  }
  beforeEach(() => {
    mockNotifyChannel.mockReset()
    mockNotifyChannel.mockResolvedValue(true)
  })

  it('a delivered alert sets the cooldown: a second run inside the window does not send again', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    await writeConfig([budget({ amount: 1000 })])
    const first = await runBudgetAlertCheck(NOW_MS)
    expect(first.undelivered).toEqual([])
    await runBudgetAlertCheck(NOW_MS + 60 * 60 * 1000)
    expect(mockNotifyChannel).toHaveBeenCalledTimes(1)
  })

  it('an alert that did not arrive sets no cooldown: the next run sends again and reports the id as undelivered', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    await writeConfig([budget({ amount: 1000 })])
    mockNotifyChannel.mockResolvedValue(false)
    const first = await runBudgetAlertCheck(NOW_MS)
    expect(first.undelivered).toEqual(['global-monthly'])
    expect(existsSync(STATE_PATH) ? JSON.parse(readFileSync(STATE_PATH, 'utf-8'))['global-monthly'] ?? null : null).toBeNull()
    await runBudgetAlertCheck(NOW_MS + 60 * 1000)
    expect(mockNotifyChannel).toHaveBeenCalledTimes(2)
  })

  it('of two budgets, only the delivered one gets a cooldown', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 2000 })
    await writeConfig([budget({ id: 'b-ok-channel', name: 'OK-CHANNEL', amount: 1000 }), budget({ id: 'b-no-channel', name: 'NO-CHANNEL', amount: 1000 })])
    // the delivery answer depends on the message, not on the order the budgets are evaluated in
    mockNotifyChannel.mockImplementation((text: string) => Promise.resolve(text.includes('OK-CHANNEL')))
    const result = await runBudgetAlertCheck(NOW_MS)
    expect(result.undelivered).toEqual(['b-no-channel'])
    const state = JSON.parse(readFileSync(STATE_PATH, 'utf-8'))
    expect(state['b-ok-channel'].hard_last_sent).toBe(NOW_MS)
    expect(state['b-no-channel']).toBeUndefined()
    // back to the plain delivered channel for the tests that follow in this file
    mockNotifyChannel.mockReset()
    mockNotifyChannel.mockResolvedValue(true)
  })
})

describe('runBudgetAlertCheck', () => {
  // budgets are DB-backed now (cost_budgets, #985 group 6/8) -- loadCostopsConfig()
  // inside runBudgetAlertCheck reads them from there, not from the file.
  async function writeConfig(budgets: BudgetEntry[]): Promise<void> {
    await replaceCostBudgets('default', budgets)
  }

  it('does nothing when no budgets are configured', async () => {
    await writeConfig([])
    await runBudgetAlertCheck(NOW_MS)
    expect(mockNotifyChannel).not.toHaveBeenCalled()
    expect(existsSync(STATE_PATH)).toBe(false)
  })

  it('notifies once for a hard-level budget and persists cooldown state', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    await writeConfig([budget({ amount: 1000 })])

    await runBudgetAlertCheck(NOW_MS)

    expect(mockNotifyChannel).toHaveBeenCalledTimes(1)
    // the text says the budget is a monthly one, so it cannot be read as the weekly Claude quota
    expect(mockNotifyChannel.mock.calls[0][0]).toMatch(/Havi tokenkeret elérve.*\nA folyó havi tokenfogyasztás/s)
    const state = JSON.parse(readFileSync(STATE_PATH, 'utf-8'))
    expect(state['global-monthly'].hard_last_sent).toBe(NOW_MS)
  })

  it('does not re-notify within the hard cooldown window (6h)', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    await writeConfig([budget({ amount: 1000 })])

    await runBudgetAlertCheck(NOW_MS)
    mockNotifyChannel.mockClear()
    await runBudgetAlertCheck(NOW_MS + 60 * 60 * 1000) // +1h, still under 6h cooldown

    expect(mockNotifyChannel).not.toHaveBeenCalled()
  })

  it('re-notifies once the hard cooldown window has elapsed', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 1000 })
    await writeConfig([budget({ amount: 1000 })])

    await runBudgetAlertCheck(NOW_MS)
    mockNotifyChannel.mockClear()
    await runBudgetAlertCheck(NOW_MS + 7 * 60 * 60 * 1000) // +7h, past 6h cooldown

    expect(mockNotifyChannel).toHaveBeenCalledTimes(1)
  })

  it('does not notify for a budget still at ok level', async () => {
    await insertRawUsage('agent-a', NOW_SEC, { input_tokens: 10 })
    await writeConfig([budget({ amount: 1000 })])

    await runBudgetAlertCheck(NOW_MS)

    expect(mockNotifyChannel).not.toHaveBeenCalled()
    expect(existsSync(STATE_PATH)).toBe(false)
  })
})
