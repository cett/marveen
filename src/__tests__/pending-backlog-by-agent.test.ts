import { describe, it, expect } from 'vitest'
import {
  createAgentMessage,
  markMessageDelivered,
  getPendingBacklogByAgent,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

// A queue behind a busy agent grows silently: the router only injects into an
// idle pane, so an agent that works for an hour accumulates an hour of messages
// and nothing anywhere says so. On 2026-07-27 an 18-row backlog built up that
// way and was read as data loss, which led to it being cleared - the one action
// that actually could have lost something.
describe('getPendingBacklogByAgent', () => {
  const uniq = () => 'backlog-' + Date.now() + '-' + Math.floor(performance.now() * 1000)

  it('counts only pending rows, and reports the oldest wait', async () => {
    const busy = uniq()
    const m1 = await createAgentMessage('a', busy, 'régi')
    await createAgentMessage('b', busy, 'újabb')
    // backdate the first one so "oldest" is a real measurement, not a tie
    await dbx.run('UPDATE agent_messages SET created_at = created_at - 3600 WHERE id = ?', m1.id)
    // a delivered row of the same agent is not backlog, however old
    const sent = await createAgentMessage('a', busy, 'elment')
    await dbx.run('UPDATE agent_messages SET created_at = created_at - 86400 WHERE id = ?', sent.id)
    await markMessageDelivered(sent.id)

    const row = (await getPendingBacklogByAgent()).find(r => r.agent === busy)
    expect(row?.pending).toBe(2)
    expect(row?.oldestAgeSeconds).toBeGreaterThanOrEqual(3600)
    expect(row?.oldestAgeSeconds).toBeLessThan(86400)
  })

  it('drops an agent off the list once its queue is drained', async () => {
    const quiet = uniq()
    const m = await createAgentMessage('a', quiet, 'egyetlen')
    expect((await getPendingBacklogByAgent()).some(r => r.agent === quiet)).toBe(true)

    await markMessageDelivered(m.id)
    expect((await getPendingBacklogByAgent()).some(r => r.agent === quiet)).toBe(false)
  })

  it('puts the longest-waiting agent first', async () => {
    // Whoever has been waiting longest is the one worth looking at, not whoever
    // happens to have the most messages -- a big fresh queue is just a busy
    // agent, one old message is an agent that will never pick it up.
    const stale = uniq() + '-stale'
    const fresh = uniq() + '-fresh'
    const old = await createAgentMessage('a', stale, 'két órája vár')
    await dbx.run('UPDATE agent_messages SET created_at = created_at - 7200 WHERE id = ?', old.id)
    await createAgentMessage('a', fresh, 'most jött')
    await createAgentMessage('b', fresh, 'ez is most jött')
    await createAgentMessage('c', fresh, 'meg ez is')

    const list = (await getPendingBacklogByAgent()).filter(r => r.agent === stale || r.agent === fresh)
    expect(list[0].agent).toBe(stale)
    expect(list[0].pending).toBe(1)        // fewer messages, but waiting longer
    expect(list[1].pending).toBe(3)
  })
})
