import { describe, it, expect } from 'vitest'
import { createAgentMessage, claimPendingForAgent, getAgentMessage } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { raceOnLockedRow } from './helpers/pg-row-race.js'

useTestDb()

// claimPendingForAgent backs the main-agent inbox PULL model. Contract:
//   - claims oldest-first (FIFO: created_at, then id) up to the cap,
//   - marks the claimed rows delivered, and
//   - NEVER double-claims (a single atomic UPDATE ... WHERE status='pending'
//     RETURNING, so two concurrent drains can't return the same message).
describe('claimPendingForAgent', () => {
  it('claims FIFO up to the cap, marks delivered, and never double-claims', async () => {
    const to = 'claimtest-' + Date.now() + '-' + Math.floor(performance.now())
    // another agent's message, older than the three below: no drain of `to` may take it
    const foreign = await createAgentMessage('subA', to + '-other', 'not yours')
    const m1 = await createAgentMessage('subA', to, 'first')
    const m2 = await createAgentMessage('subB', to, 'second')
    await createAgentMessage('subC', to, 'third')

    // cap=2 -> the two OLDEST, in FIFO order
    const batch1 = await claimPendingForAgent(to, 2)
    expect(batch1.map(m => m.content)).toEqual(['first', 'second'])
    expect(batch1.every(m => m.status === 'delivered')).toBe(true)

    // next drain -> only the remaining one, with NO overlap (no double-claim)
    const ids1 = new Set([m1.id, m2.id])
    const batch2 = await claimPendingForAgent(to, 10)
    expect(batch2.map(m => m.content)).toEqual(['third'])
    expect(batch2.some(m => ids1.has(m.id))).toBe(false)

    // inbox drained empty
    expect(await claimPendingForAgent(to, 10)).toEqual([])
    expect((await getAgentMessage(foreign.id))!.status).toBe('pending')
  })

  it('returns [] for an agent with no pending messages', async () => {
    const foreign = await createAgentMessage('subA', 'claimtest-busy', 'not yours')
    expect(await claimPendingForAgent('claimtest-empty-' + Date.now(), 10)).toEqual([])
    expect((await getAgentMessage(foreign.id))!.status).toBe('pending')
  })

  it('two drains in flight hand every message out exactly once', async () => {
    const to = 'claimtest-race'
    const first = await createAgentMessage('subA', to, 'first')
    const second = await createAgentMessage('subB', to, 'second')

    const batches = await raceOnLockedRow('SELECT id FROM agent_messages WHERE id = ? FOR UPDATE', [first.id], [
      () => claimPendingForAgent(to, 10),
      () => claimPendingForAgent(to, 10),
    ])

    expect(batches.flat().map(m => m.id).sort((a, b) => a - b)).toEqual([first.id, second.id])
  })
})
