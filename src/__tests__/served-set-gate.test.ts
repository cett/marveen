// Only a global admin changes which tenant an agent serves. SQLite run; the cells are in
// helpers/served-set-gate-cells.ts, shared with the PostgreSQL run.
import { vi } from 'vitest'
import { initDatabase } from '../db.js'
import { defineServedSetGateCells, gateHumanSessionOf, GATE_AGENTS } from './helpers/served-set-gate-cells.js'

vi.hoisted(() => {
  // the tenant delete route reads the vault of the store directory: a scratch one, never the checkout's
  process.env['MARVEEN_STORE_DIR'] = `${process.env['TMPDIR'] ?? '/tmp'}/served-set-gate-store-${process.pid}`
})
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), MAIN_AGENT_ID: 'agent-main' }))
vi.mock('../web/approval-human-only.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/approval-human-only.js')>()),
  humanSessionOf: (req: unknown) => gateHumanSessionOf(req),
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => GATE_AGENTS,
  isKnownAgent: (name: string) => GATE_AGENTS.includes(name),
}))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))

defineServedSetGateCells(() => { initDatabase(':memory:'); return Promise.resolve() })
