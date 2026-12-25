// getPendingMessages is the router's queue: the order it returns is the order the messages are typed in. created_at is
// whole seconds, so messages of one second tie, and PostgreSQL gives tied rows no order of their own: they came out as
// they happened to lie on disk. A real database, neutral fixtures (agent-a, agent-b).

import { describe, it, expect } from 'vitest'
import { createAgentMessage, getPendingMessages, markMessageDelivered, requeueDeliveredMessage } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

const TO = 'agent-b'
const SECOND = 1000

/** Three messages of one second whose first one lies LAST on disk: it was delivered and requeued, which rewrites the row. */
async function sameSecondWithFirstRowMoved(): Promise<number[]> {
  const ids: number[] = []
  for (const body of ['one', 'two', 'three']) ids.push((await createAgentMessage('agent-a', TO, body)).id)
  await dbx.run('UPDATE agent_messages SET created_at = ?', SECOND)
  expect(await markMessageDelivered(ids[0])).toBe(true)
  expect(await requeueDeliveredMessage(ids[0], TO, 'default')).toBe(true)
  // the premise: the physical order is no longer the insert order
  const onDisk = await dbx.all<{ id: number }>('SELECT id FROM agent_messages ORDER BY ctid')
  expect(onDisk.map((r) => r.id)).toEqual([ids[1], ids[2], ids[0]])
  return ids
}

const idsOf = async (toAgent?: string, tenantId?: string) => (await getPendingMessages(toAgent, tenantId)).map((m) => m.id)

describe('getPendingMessages: messages of the same second come out in the order they were sent', () => {
  it.each([
    ['the whole queue', undefined, undefined],
    ['one recipient', TO, undefined],
    ['the whole queue of one tenant', undefined, 'default'],
    ['one recipient in one tenant', TO, 'default'],
  ])('%s', async (_name, toAgent, tenantId) => {
    const ids = await sameSecondWithFirstRowMoved()
    expect(await idsOf(toAgent, tenantId)).toEqual(ids)
  })

  it('the time still comes first: an older message with a higher id is ahead of a newer one', async () => {
    const [first, second, third] = await sameSecondWithFirstRowMoved()
    await dbx.run('UPDATE agent_messages SET created_at = ? WHERE id = ?', SECOND - 1, third)
    expect(await idsOf()).toEqual([third, first, second])
    expect(await idsOf(TO)).toEqual([third, first, second])
  })
})
