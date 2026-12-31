import { describe, it, expect, vi } from 'vitest'
import { saveMemory } from '../db.js'
import { dbx } from '../db/facade.js'
import { useTestDb } from './helpers/with-test-db.js'

// The main-agent id is a value other than the column default ('marveen') on purpose: with the default, a write that forgets
// the id would pass this test too. config.ts reads its env from the .env file only, so the constant is overridden here.
vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, MAIN_AGENT_ID: 'tsave-main-agent' }
})

useTestDb()

// saveMemory writes agent_id explicitly (the baseline will have no default for that column, so a write that relied on the
// default would fail there, and this is the write that did rely on it).
describe('saveMemory writes the main-agent id explicitly', () => {
  it('agent_id is MAIN_AGENT_ID for a memory saved without an agent argument', async () => {
    const content = `tsave-agent-id ${Date.now()} ${Math.random()}`
    await saveMemory('chat-tsave', content, 'semantic')
    const row = (await dbx.get('SELECT agent_id FROM memories WHERE content = ?', content)) as { agent_id: string } | undefined
    expect(row?.agent_id).toBe('tsave-main-agent')
  })
})
