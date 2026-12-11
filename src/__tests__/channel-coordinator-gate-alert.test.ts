// The sender list of the channel coordinator, closed for ten minutes: one alert to the owner (G2e).
//
// The list is read once per batch. A closed list holds the owner's update (the offset does not move, the batch stops), so the
// message waits; Telegram drops an update it has not seen confirmed after about a day. The alert says so once, when the list has
// been closed for GATE_CLOSED_ALERT_MS without a good read in between. The clock is injected, so the cells run in fake time.
//
// Pinned: nothing at nine minutes; one alert at ten; a second reason in the same outage is not a second alert; a good read resets
// and the next outage alerts after its own ten minutes; a list that is always readable never alerts; the text carries no value
// from the file; the held update is not settled while the list is closed.
//
// Privacy: neutral fixtures only (the owner chat is the fixture constant).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useTestDb } from './helpers/with-test-db.js'
import { OWNER_CHAT, useAccessFile } from './helpers/coordinator-access.js'
import {
  GATE_CLOSED_ALERT_MS,
  processBatch,
  lastBatchStoppedOnFailure,
  resetSenderGateAlertForTests,
  setSenderGateAlertForTests,
} from '../channel-coordinator-main.js'

useTestDb()
const access = useAccessFile()

const MIN = 60_000
let clock = 0
const sent: string[] = []

beforeEach(() => {
  clock = 1_700_000_000_000
  sent.length = 0
  resetSenderGateAlertForTests()
  setSenderGateAlertForTests({ now: () => clock, send: (message) => { sent.push(message) } })
})
afterEach(() => { resetSenderGateAlertForTests() })

/** The owner's message, one update. */
const ownerUpdate = (updateId: number) => [{
  update_id: updateId,
  message: { message_id: updateId, date: 1, text: 'hi', chat: { id: OWNER_CHAT }, from: { id: OWNER_CHAT, username: 'user-a' } },
}]
/** One batch with the owner's update: the list is read once. */
const batch = (updateId = 1) => processBatch(ownerUpdate(updateId))

describe('a closed sender list: the owner is told once, after ten minutes', () => {
  it('the window is ten minutes', () => {
    expect(GATE_CLOSED_ALERT_MS).toBe(10 * MIN)
  })

  it('nine minutes closed: no alert, and the batch is held (not settled, the offset does not move)', async () => {
    access.write(null)
    expect(await batch()).toBeNull()
    expect(lastBatchStoppedOnFailure()).toBe(true)
    clock += 9 * MIN
    expect(await batch()).toBeNull()
    expect(sent).toEqual([])
  })

  it('ten minutes closed: exactly one alert', async () => {
    access.write(null)
    await batch()
    clock += 10 * MIN
    await batch()
    expect(sent.length).toBe(1)
    expect(sent[0]).toContain('10 perce')
  })

  it('a second reason inside the same outage is not a second alert', async () => {
    access.write(null)
    await batch()
    clock += 10 * MIN
    await batch()
    access.write('{not json')
    clock += 2 * MIN
    await batch()
    access.write({ allowFrom: '1001' })
    clock += 3 * MIN
    await batch()
    expect(sent.length).toBe(1)
  })

  it('a good read resets; the next outage alerts after its own ten minutes, not the earlier clock', async () => {
    access.write(null)
    await batch()
    clock += 10 * MIN
    await batch()
    expect(sent.length).toBe(1)

    access.write({ dmPolicy: 'allowlist', allowFrom: [String(OWNER_CHAT)], groups: {}, pending: {} })
    clock += 1 * MIN
    expect(await batch(2)).toBe(2)

    access.write(null)
    clock += 1 * MIN
    await batch(3)
    clock += 9 * MIN
    await batch(3)
    expect(sent.length).toBe(1)
    clock += 1 * MIN
    await batch(3)
    expect(sent.length).toBe(2)
  })

  it('a list that is readable for the whole time never alerts', async () => {
    for (let i = 0; i < 4; i++) {
      clock += 10 * MIN
      await batch(10 + i)
    }
    expect(sent).toEqual([])
  })

  it('the text names the time and carries no value from the file', async () => {
    access.write('{"allowFrom":["1001","2002"]')
    await batch()
    clock += 10 * MIN
    await batch()
    expect(sent.length).toBe(1)
    expect(sent[0]).not.toContain(String(OWNER_CHAT))
    expect(sent[0]).not.toContain('2002')
    expect(sent[0]).not.toContain('allowFrom')
  })
})
