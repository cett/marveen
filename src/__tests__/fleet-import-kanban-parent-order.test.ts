// A fleet file may list a kanban card before its parent. kanban_cards.parent_id is a foreign key, checked at every
// insert, and the import is one transaction, so a child written first used to roll the whole restore back. The import
// now writes a parent before its children, whatever the order of the file. A card whose parent is neither on this host
// nor in the file, or that stands on a cycle of parents, goes in without a parent. The real importFleet on the test
// database (useTestDb), with the same throwaway-directory harness as fleet-import-autonomy-gate.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

const { TMP_ROOT, STORE_DIR, TASKS_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync, mkdirSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'fleet-kanban-parent-order-test-'))
  const store = join(root, 'store')
  mkdirSync(store, { recursive: true })
  return { TMP_ROOT: root, STORE_DIR: store, TASKS_DIR: join(root, 'tasks') }
})
afterAll(() => {
  const { rmSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => TMP_ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../web/agent-config.js', () => ({ AGENTS_BASE_DIR: '/mock/agents', listAgentNames: () => [] }))
vi.mock('../web/atomic-write.js', async () => {
  const { writeFileSync } = await import('node:fs')
  return { atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8') }
})
vi.mock('../web/scheduled-tasks-io.js', () => ({ SCHEDULED_TASKS_DIR: TASKS_DIR }))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: STORE_DIR }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: TMP_ROOT, STORE_DIR, MAIN_AGENT_ID: 'agent-a', BOT_NAME: 'TestBot', BRAND_NAME: 'TestBot', OWNER_NAME: 'test', CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('../web/vault-bindings.js', () => ({ getBindings: () => [] }))
vi.mock('../env.js', () => ({ updateEnvFile: vi.fn() }))

import { importFleet } from '../web/fleet-transfer.js'

useTestDb()

const TOKEN = { apply: true, actor: 'main-token' }

// A card as the export writes it. Only the fields the import requires are set; parent_id is the one under test.
const card = (id: string, parentId: string | null) => ({
  id, title: `card ${id}`, description: null, test_steps: null, status: 'planned', assignee: null, priority: 'normal',
  project: null, due_date: null, start_date: null, sort_order: 0, created_at: 1, updated_at: 1, archived_at: null,
  parent_id: parentId, dispatched_at: null,
})
const fleet = (cards: unknown[]) => JSON.stringify({
  schemaVersion: 1, exportedAt: '2026-01-01T00:00:00.000Z', sourceHost: 'test-host', agents: [], skills: [], scheduledTasks: [], memories: [], dailyLogs: [],
  kanban: { cards, comments: [], cardEvents: [], labels: [], cardLabels: [] }, ideaBox: { ideas: [], comments: [], statusLog: [] }, schedules: [], importSources: [],
  dashboardSettings: { autonomy: [], autoRestart: {}, agentsDesired: {}, norbertPersonal: {}, modelFallback: {}, federation: {}, costopsConfig: {}, egressAllowlist: {} },
})
const parentOf = async (id: string) => (await dbx.all<{ parent_id: string | null }>('SELECT parent_id FROM kanban_cards WHERE id = ?', id))[0]?.parent_id

beforeEach(async () => {
  vi.clearAllMocks()
  await dbx.run('DELETE FROM kanban_cards')
})

describe('kanban cards in a fleet file: the parent goes in before its children', () => {
  it('a child listed before its parent is written, with the parent link kept', async () => {
    await importFleet(fleet([card('child', 'parent'), card('parent', null)]), TOKEN)
    expect(await parentOf('child')).toBe('parent')
    expect(await parentOf('parent')).toBeNull()
  })

  it('a deep chain listed in reverse order keeps every link', async () => {
    await importFleet(fleet([card('c', 'b'), card('b', 'a'), card('a', null)]), TOKEN)
    expect(await parentOf('c')).toBe('b')
    expect(await parentOf('b')).toBe('a')
    expect(await parentOf('a')).toBeNull()
  })

  it('a parent that is neither in the file nor on the host: the card goes in without a parent', async () => {
    await importFleet(fleet([card('orphan', 'missing-parent')]), TOKEN)
    expect(await parentOf('orphan')).toBeNull()
  })

  it('a cycle of parents: every card goes in, none of them with a parent', async () => {
    await importFleet(fleet([card('x', 'y'), card('y', 'x'), card('z', null)]), TOKEN)
    expect(await parentOf('x')).toBeNull()
    expect(await parentOf('y')).toBeNull()
    expect(await parentOf('z')).toBeNull()
  })

  it('a card that is its own parent goes in without a parent', async () => {
    await importFleet(fleet([card('self', 'self')]), TOKEN)
    expect(await parentOf('self')).toBeNull()
  })
})
