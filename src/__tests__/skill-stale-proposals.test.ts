// The automatic close of stale pending proposals (card 6371ca16). A pending 'modify' proposal is closed, in the transaction of
// the live write that outran it, when the live state no longer matches the state it was built on, or the skill is revoked
// or deleted. The close is status 'expired' with decision_ref 'superseded:<reason>', the text stays on the row, the close is
// audited, and an agent submitter gets a system notice once the transaction commits. A real test database throughout.
import { describe, it, expect } from 'vitest'
import {
  dbx, createSkill, updateSkill, deleteSkill, revokeSkill, decideSkillRevision, listPendingRevisions,
} from '../db.js'
import { afterOutermostCommit } from '../db/facade.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

const SYSTEM = { kind: 'system' as const, id: null }
const REVIEWER = { kind: 'human' as const, id: 'reviewer' }
const AGENT = { kind: 'agent' as const, id: 'agent-a' }
const PLAIN = '---\nname: x\ndescription: d\n---\nbody\n'
const PRIVILEGED = '---\nname: x\ndescription: d\nallowed-tools: Bash\n---\nbody\n'

async function liveSkill(id: string): Promise<void> {
  const r = await createSkill({ id, name: id, description: 'original description', content: PLAIN, tenant_id: 'fleet' }, SYSTEM, {})
  if (r.outcome !== 'created') throw new Error('fixture did not create a live skill')
}

/** A privileged text proposal; a different `text` makes a different proposal (an identical one would be deduplicated). */
async function propose(id: string, text: string, actor: { kind: 'system' | 'agent'; id: string | null } = SYSTEM): Promise<number> {
  const r = await updateSkill(id, { content: text }, actor, {}, { gatePrivilege: true })
  if (r.outcome !== 'pending') throw new Error('fixture did not queue a pending modify')
  return r.revision.id
}

const revisionRow = (id: number) => dbx.get<{ status: string; decision_ref: string | null; decided_by: string | null; content: string }>(
  'SELECT status, decision_ref, decided_by, content FROM skill_revisions WHERE id = ?', id)

describe('a live write closes the proposals it outran', () => {
  it('a revoked skill closes its pending proposal (superseded:skill_not_live), and the text stays', async () => {
    await liveSkill('agent/a/revoked')
    const id = await propose('agent/a/revoked', PRIVILEGED)
    expect((await revokeSkill('agent/a/revoked', SYSTEM, 'test')).outcome).toBe('revoked')
    expect(await decideSkillRevision(id, 'activate', REVIEWER)).toEqual({ outcome: 'not_pending' })
    expect(await revisionRow(id)).toMatchObject({ status: 'expired', decision_ref: 'superseded:skill_not_live', decided_by: null })
    expect((await revisionRow(id))?.content).toBe(PRIVILEGED)
    expect(await listPendingRevisions('agent/a/revoked')).toHaveLength(0)
  })

  it('a deleted skill closes its pending proposals too', async () => {
    await liveSkill('agent/a/deleted')
    const id = await propose('agent/a/deleted', PRIVILEGED)
    expect(await deleteSkill('agent/a/deleted', SYSTEM)).toBe(true)
    expect(await revisionRow(id)).toMatchObject({ status: 'expired', decision_ref: 'superseded:skill_not_live' })
  })

  it('an activation closes the other proposals built on the old state, and keeps their text', async () => {
    await liveSkill('agent/a/two')
    const first = await propose('agent/a/two', PRIVILEGED)
    const second = await propose('agent/a/two', PRIVILEGED.replace('body', 'body two'))
    expect(await decideSkillRevision(first, 'activate', REVIEWER)).toEqual(expect.objectContaining({ outcome: 'activated' }))
    expect(await revisionRow(first)).toMatchObject({ status: 'activated' })
    expect(await revisionRow(second)).toMatchObject({ status: 'expired', decision_ref: 'superseded:state_moved' })
    expect((await revisionRow(second))?.content).toBe(PRIVILEGED.replace('body', 'body two'))
  })

  // A global skill's row and its revisions are written under the row security of the app role: a close that the database
  // refuses without an error would change 0 rows, and closeStaleProposals fails the write on that (it is not silent).
  it('a global skill: the close lands under the app role too', async () => {
    await createSkill({ id: 'global/app-close', name: 'g', description: 'original description', content: PLAIN, tenant_id: 'fleet', is_global: true }, SYSTEM, {})
    const id = await propose('global/app-close', PRIVILEGED)
    await updateSkill('global/app-close', { description: 'edited' }, SYSTEM, {})
    expect(await revisionRow(id)).toMatchObject({ status: 'expired', decision_ref: 'superseded:state_moved' })
    expect((await dbx.get<{ description: string }>("SELECT description FROM skills WHERE id = 'global/app-close'"))?.description).toBe('edited')
  })

  it('a description-only edit closes the proposal with superseded:state_moved', async () => {
    await liveSkill('agent/a/desc-close')
    const id = await propose('agent/a/desc-close', PRIVILEGED)
    await updateSkill('agent/a/desc-close', { description: 'edited' }, SYSTEM, {})
    expect(await revisionRow(id)).toMatchObject({ status: 'expired', decision_ref: 'superseded:state_moved' })
  })

  it('two activations racing on one skill: exactly one is activated, the other is refused and closed', async () => {
    await liveSkill('agent/a/race')
    const first = await propose('agent/a/race', PRIVILEGED)
    const second = await propose('agent/a/race', PRIVILEGED.replace('body', 'body two'))
    const outcomes = await Promise.all([
      decideSkillRevision(first, 'activate', REVIEWER),
      decideSkillRevision(second, 'activate', REVIEWER),
    ])
    const kinds = outcomes.map((o) => o.outcome).sort()
    expect(kinds).toEqual(['activated', 'not_pending'])
    const loser = outcomes[0].outcome === 'activated' ? second : first
    expect(await revisionRow(loser)).toMatchObject({ status: 'expired', decision_ref: 'superseded:state_moved' })
  })
})

describe('the notice to the submitter', () => {
  it('an agent submitter gets a system message once the closing write has committed', async () => {
    await liveSkill('agent/a/notice')
    await propose('agent/a/notice', PRIVILEGED, AGENT)
    await updateSkill('agent/a/notice', { description: 'edited' }, SYSTEM, {})
    const rows = await dbx.all<{ from_agent: string; to_agent: string; content: string }>(
      "SELECT from_agent, to_agent, content FROM agent_messages WHERE to_agent = 'agent-a'")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ from_agent: 'system', to_agent: 'agent-a' })
    expect(rows[0].content).toContain('agent/a/notice')
    // the notice carries no proposal text
    expect(rows[0].content).not.toContain('allowed-tools')
  })

  it('the notice asks for a resubmission when the change is still wanted', async () => {
    await liveSkill('agent/a/resubmit')
    await propose('agent/a/resubmit', PRIVILEGED, AGENT)
    await updateSkill('agent/a/resubmit', { description: 'edited' }, SYSTEM, {})
    const rows = await dbx.all<{ content: string }>("SELECT content FROM agent_messages WHERE to_agent = 'agent-a'")
    expect(rows[0].content).toContain('küldd újra')
    expect(rows[0].content).not.toContain('Nincs teendőd')
  })

  it('a revoked skill sends no notice: the proposal is closed, not to be resubmitted', async () => {
    await liveSkill('agent/a/revoked-quiet')
    const id = await propose('agent/a/revoked-quiet', PRIVILEGED, AGENT)
    await revokeSkill('agent/a/revoked-quiet', SYSTEM, 'withdrawn')
    expect(await revisionRow(id)).toMatchObject({ status: 'expired', decision_ref: 'superseded:skill_not_live' })
    const rows = await dbx.all("SELECT id FROM agent_messages WHERE to_agent = 'agent-a'")
    expect(rows).toHaveLength(0)
  })

  it('a pending create closes when its placeholder is deleted', async () => {
    const r = await createSkill({ id: 'agent/a/create-gone', name: 'c', content: PRIVILEGED, tenant_id: 'fleet' }, SYSTEM, {}, { gatePrivilege: true })
    if (r.outcome !== 'pending') throw new Error('expected a pending create')
    expect(await deleteSkill('agent/a/create-gone', SYSTEM, {}, { requireLive: false })).toBe(true)
    expect(await revisionRow(r.revision.id)).toMatchObject({ status: 'expired', decision_ref: 'superseded:skill_not_live' })
  })

  it('a pending create whose skill is no longer pending_review is listed as stale, and activation agrees', async () => {
    const r = await createSkill({ id: 'agent/a/create-stale', name: 'c', content: PRIVILEGED, tenant_id: 'fleet' }, SYSTEM, {}, { gatePrivilege: true })
    if (r.outcome !== 'pending') throw new Error('expected a pending create')
    await dbx.run("UPDATE skills SET status = 'live' WHERE id = 'agent/a/create-stale'")
    expect((await listPendingRevisions('agent/a/create-stale'))[0]).toMatchObject({ id: r.revision.id, stale: true, stale_reason: 'skill_not_live' })
    expect(await decideSkillRevision(r.revision.id, 'activate', REVIEWER)).toEqual({ outcome: 'skill_not_decidable' })
  })

  it('a system submitter gets no notice', async () => {
    await liveSkill('agent/a/no-notice')
    await propose('agent/a/no-notice', PRIVILEGED)
    await updateSkill('agent/a/no-notice', { description: 'edited' }, SYSTEM, {})
    const rows = await dbx.all('SELECT id FROM agent_messages WHERE from_agent = ?', 'system')
    expect(rows).toHaveLength(0)
  })

  it('an after-commit hook of a rolled-back transaction does not run; one of a committed transaction does', async () => {
    const ran: number[] = []
    await expect(dbx.tx(() => {
      afterOutermostCommit(() => { ran.push(1); return Promise.resolve() })
      throw new Error('rolled back on purpose')
    })).rejects.toThrow('rolled back on purpose')
    expect(ran).toEqual([])
    await dbx.tx(() => {
      afterOutermostCommit(() => { ran.push(2); return Promise.resolve() })
      return Promise.resolve()
    })
    expect(ran).toEqual([2])
  })
})
