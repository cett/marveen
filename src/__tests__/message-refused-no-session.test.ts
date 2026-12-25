import { describe, it, expect } from 'vitest'
import {
  createAgentMessage,
  markMessageRefused,
  markMessageNoSession,
  markMessageDelivered,
  getAgentMessage,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

// Refused_reason / no_session_at are additive
// columns on agent_messages, not a widened status CHECK -- a refusal
// persists as status='failed' plus refused_reason, and no_session_at is a
// timestamp on an otherwise still-pending row.
describe('markMessageRefused', () => {
  it('sets status=failed and refused_reason, distinct from a plain failure', async () => {
    const bystander = await createAgentMessage('agent-a', 'agent-b', 'another thing')
    const msg = await createAgentMessage('agent-a', 'agent-b', 'do the thing')
    expect(await markMessageRefused(msg.id, 'not my job')).toBe(true)
    const row = await getAgentMessage(msg.id)
    expect(row?.status).toBe('failed')
    expect(row?.refused_reason).toBe('not my job')
    expect(row?.completed_at).not.toBeNull()
    expect(await getAgentMessage(bystander.id)).toMatchObject({ status: 'pending', refused_reason: null, completed_at: null })
  })

  it('returns false for a non-existent id', async () => {
    const bystander = await createAgentMessage('agent-a', 'agent-b', 'another thing')
    expect(await markMessageRefused(999999999, 'nope')).toBe(false)
    expect(await getAgentMessage(bystander.id)).toMatchObject({ status: 'pending', refused_reason: null })
  })
})

describe('markMessageNoSession', () => {
  it('stamps no_session_at on a pending row without changing its status', async () => {
    const bystander = await createAgentMessage('agent-a', 'agent-c', 'other ping')
    const msg = await createAgentMessage('agent-a', 'agent-c', 'ping')
    expect(await markMessageNoSession(msg.id)).toBe(true)
    const row = await getAgentMessage(msg.id)
    expect(row?.status).toBe('pending')
    expect(row?.no_session_at).not.toBeNull()
    expect((await getAgentMessage(bystander.id))?.no_session_at).toBeNull()
  })

  it('keeps the FIRST timestamp on repeated calls (COALESCE)', async () => {
    const msg = await createAgentMessage('agent-a', 'agent-d', 'ping again')
    await markMessageNoSession(msg.id)
    const first = (await getAgentMessage(msg.id))?.no_session_at
    await markMessageNoSession(msg.id)
    const second = (await getAgentMessage(msg.id))?.no_session_at
    expect(second).toBe(first)
    // both calls above fall in the same second; an old stamp tells a kept value from a rewritten one
    await dbx.run('UPDATE agent_messages SET no_session_at = ? WHERE id = ?', 1700000000, msg.id)
    expect(await markMessageNoSession(msg.id)).toBe(true)
    expect((await getAgentMessage(msg.id))?.no_session_at).toBe(1700000000)
  })

  it('is a no-op once the row is no longer pending', async () => {
    const msg = await createAgentMessage('agent-a', 'agent-e', 'ping once more')
    expect(await markMessageDelivered(msg.id)).toBe(true)
    expect(await markMessageNoSession(msg.id)).toBe(false)
    expect((await getAgentMessage(msg.id))?.no_session_at).toBeNull()
  })
})

// envelope is a plain additive column, same shape as
// refused_reason/no_session_at above -- round-trip it against the real db.
describe('createAgentMessage envelope', () => {
  it('is null when not passed', async () => {
    const msg = await createAgentMessage('agent-a', 'agent-b', 'no envelope here')
    expect(msg.envelope).toBeNull()
    expect((await getAgentMessage(msg.id))?.envelope).toBeNull()
  })

  it('persists a passed envelope string on both the return value and the live row', async () => {
    const msg = await createAgentMessage('agent-a', 'agent-b', 'with envelope', null, null, 'default', '{"branch":"feat/x"}')
    expect(msg.envelope).toBe('{"branch":"feat/x"}')
    expect((await getAgentMessage(msg.id))?.envelope).toBe('{"branch":"feat/x"}')
  })
})
