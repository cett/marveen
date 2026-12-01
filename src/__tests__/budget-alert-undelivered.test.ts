// A due budget alert with the REAL delivery path and no channel configured: deliverToChannel answers false (it does not throw),
// so the run reports the budget as undelivered and sets no cooldown. Only the budget evaluation and the config are stubbed.
import { describe, it, expect, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const { STORE } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'budget-undelivered-'))
  mkdirSync(join(root, 'store'), { recursive: true })
  return { STORE: join(root, 'store') }
})

// no channel: the token and the chat id are empty, exactly as on a channel-less install
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  STORE_DIR: STORE,
  CHANNEL_TOKEN: '',
  CHANNEL_CHAT_ID: '',
}))
vi.mock('../costops/config.js', () => ({
  loadCostopsConfig: () => Promise.resolve({
    config: { budgets: [{ id: 'due-budget', name: 'Due budget', scope: 'global', amount: 1000, warning_threshold: 0.8, hard_threshold: 1.0 }] },
  }),
}))
vi.mock('../costops/budget-alert.js', () => ({
  evaluateBudgets: () => Promise.resolve([{
    budget: { id: 'due-budget', name: 'Due budget', scope: 'global', amount: 1000, warning_threshold: 0.8, hard_threshold: 1.0 },
    spent: 2000, ratio: 2, level: 'hard', blocked: false,
  }]),
}))

import { runBudgetAlertCheck } from '../costops/budget-alert-runner.js'

describe('an alert with no channel configured is undelivered, and sets no cooldown', () => {
  it('the real delivery answers false: the budget is reported undelivered and no state is written', async () => {
    const result = await runBudgetAlertCheck(Date.now())
    expect(result.undelivered).toEqual(['due-budget'])
    expect(existsSync(join(STORE, 'budget-alert-state.json'))).toBe(false)
  })

  it('the next run is due again: the same budget is still undelivered, not cooled down', async () => {
    const result = await runBudgetAlertCheck(Date.now() + 60 * 1000)
    expect(result.undelivered).toEqual(['due-budget'])
  })
})
