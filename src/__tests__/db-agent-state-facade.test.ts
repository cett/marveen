// The pilot module on the async facade: agent_state. The operations return Promises and go through dbx;
// the synchronous twins for the boot chain give the same rows (that nothing but the boot chain calls them is
// pinned for every twin at once in db-boot-sync-twins.test.ts).

import { describe, it, expect } from 'vitest'
import { getAgentState, setAgentState, getDbContextStats } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

describe('getAgentState / setAgentState (async, through dbx)', () => {
  it('return Promises', async () => {
    const write = setAgentState('pilot-a', 'gate_run_state', { n: 1 })
    expect(write).toBeInstanceOf(Promise)
    await write
    const read = getAgentState('pilot-a', 'gate_run_state')
    expect(read).toBeInstanceOf(Promise)
    expect(await read).toMatchObject({ agent_id: 'pilot-a', state_key: 'gate_run_state', state_value: '{"n":1}', tenant_id: 'default' })
  })

  it('upsert: the second write replaces the value and keeps one row', async () => {
    await setAgentState('pilot-a', 'gate_run_state', { n: 1 })
    await setAgentState('pilot-a', 'gate_run_state', { n: 2 })
    expect((await getAgentState('pilot-a', 'gate_run_state'))?.state_value).toBe('{"n":2}')
  })

  it('a missing row is undefined, and the tenant id is stored', async () => {
    expect(await getAgentState('nobody', 'gate_run_state')).toBeUndefined()
    await setAgentState('pilot-t', 'blackboard_hygiene_nudges', { x: 1 }, 'acme')
    expect((await getAgentState('pilot-t', 'blackboard_hygiene_nudges'))?.tenant_id).toBe('acme')
  })

  it('go through the facade (counted as db calls)', async () => {
    await setAgentState('pilot-c', 'gate_run_state', 1)
    await getAgentState('pilot-c', 'gate_run_state')
    expect(getDbContextStats().total).toBe(2)
  })
})

