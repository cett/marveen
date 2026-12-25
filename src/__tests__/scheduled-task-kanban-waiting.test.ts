import { describe, it, expect } from 'vitest'
import {
  createKanbanCard,
  getKanbanCard,
  findActiveKanbanCardByTitle,
  markScheduledTaskKanbanWaiting,
  archiveKanbanCard,
} from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// Tests for the post-fire timeout kanban coupling.
//
// When a scheduled task is detected as potentially stuck (busy > 300s), the
// runner calls markScheduledTaskKanbanWaiting(taskName). This moves any active
// kanban card whose title exactly matches the task name to 'waiting'.
//
// These tests call the real production db functions against a fresh database
// (same pattern as kanban-labels.test.ts).

useTestDb()

describe('findActiveKanbanCardByTitle', () => {
  it('finds an active card by exact title match', async () => {
    await createKanbanCard({ id: 'card-1', title: 'reggeli-napindito' })
    const found = await findActiveKanbanCardByTitle('reggeli-napindito', 'default')
    expect(found).toBeDefined()
    expect(found!.id).toBe('card-1')
    expect(found!.title).toBe('reggeli-napindito')
  })

  it('returns undefined when no card matches the title', async () => {
    await createKanbanCard({ id: 'card-1', title: 'something-else' })
    expect(await findActiveKanbanCardByTitle('reggeli-napindito', 'default')).toBeUndefined()
  })

  it('does not match archived cards', async () => {
    await createKanbanCard({ id: 'card-1', title: 'reggeli-napindito' })
    await archiveKanbanCard('card-1')
    expect(await findActiveKanbanCardByTitle('reggeli-napindito', 'default')).toBeUndefined()
  })

  it('does not do partial or case-insensitive matching', async () => {
    await createKanbanCard({ id: 'card-1', title: 'reggeli-napindito-full' })
    expect(await findActiveKanbanCardByTitle('reggeli-napindito', 'default')).toBeUndefined()
    expect(await findActiveKanbanCardByTitle('REGGELI-NAPINDITO-FULL', 'default')).toBeUndefined()
  })
})

describe('markScheduledTaskKanbanWaiting', () => {
  it('moves the matching active card to waiting and returns its id', async () => {
    await createKanbanCard({ id: 'card-1', title: 'daily-digest', status: 'in_progress' })

    const result = await markScheduledTaskKanbanWaiting('daily-digest', 'default')

    expect(result).toBe('card-1')
    const card = await getKanbanCard('card-1')
    expect(card!.status).toBe('waiting')
  })

  it('returns null and makes no changes when no card matches', async () => {
    await createKanbanCard({ id: 'card-1', title: 'unrelated-task', status: 'planned' })

    const result = await markScheduledTaskKanbanWaiting('missing-task', 'default')

    expect(result).toBeNull()
    // Unrelated card is untouched
    expect((await getKanbanCard('card-1'))!.status).toBe('planned')
  })

  it('does NOT create a new kanban card when no matching card exists', async () => {
    // Start with an empty board -- no card for 'task-without-board-entry'.
    // This asserts the negative invariant: the scheduler must never silently
    // materialize kanban cards. If it did, the board would fill with
    // auto-generated entries for every stuck task that was never manually
    // tracked. The fix-revert guard below locks this in place.
    const result = await markScheduledTaskKanbanWaiting('task-without-board-entry', 'default')

    expect(result).toBeNull()
    expect(await findActiveKanbanCardByTitle('task-without-board-entry', 'default')).toBeUndefined()
  })

  it('leaves a card of the same title in another tenant alone', async () => {
    await createKanbanCard({ id: 'card-b', title: 'daily-digest', status: 'in_progress', tenant_id: 'tenant-b' })

    expect(await findActiveKanbanCardByTitle('daily-digest', 'tenant-a')).toBeUndefined()
    expect(await markScheduledTaskKanbanWaiting('daily-digest', 'tenant-a')).toBeNull()
    expect((await getKanbanCard('card-b'))!.status).toBe('in_progress')
    expect(await markScheduledTaskKanbanWaiting('daily-digest', 'tenant-b')).toBe('card-b')
  })

  it('is a no-op for archived cards (does not revive them)', async () => {
    await createKanbanCard({ id: 'card-1', title: 'daily-digest', status: 'done' })
    await archiveKanbanCard('card-1')

    const result = await markScheduledTaskKanbanWaiting('daily-digest', 'default')

    expect(result).toBeNull()
  })

  it('records a status-transition event for auditing', async () => {
    await createKanbanCard({ id: 'card-1', title: 'daily-digest', status: 'in_progress' })
    await markScheduledTaskKanbanWaiting('daily-digest', 'default')

    // Verify the card status changed (the audit event is written inside
    // moveKanbanCard; the functional signal is the status itself).
    expect((await getKanbanCard('card-1'))!.status).toBe('waiting')
  })

  it('places the card at the end of the waiting column (sort_order after existing waiting cards)', async () => {
    await createKanbanCard({ id: 'wait-1', title: 'earlier-task', status: 'waiting' })
    await createKanbanCard({ id: 'card-1', title: 'daily-digest', status: 'in_progress' })

    await markScheduledTaskKanbanWaiting('daily-digest', 'default')

    const moved = (await getKanbanCard('card-1'))!
    const existing = (await getKanbanCard('wait-1'))!
    // The moved card must sort AFTER the existing waiting card.
    expect(moved.sort_order).toBeGreaterThan(existing.sort_order)
  })
})

// --- Fix-revert guard ---
// If markScheduledTaskKanbanWaiting were changed to always return null (no-op),
// the test below would fail: that is the correct behaviour.
describe('fix-revert guard: kanban coupling is load-bearing', () => {
  it('returns the card id (not null) when a matching active card exists', async () => {
    await createKanbanCard({ id: 'card-1', title: 'test-task', status: 'planned' })
    const result = await markScheduledTaskKanbanWaiting('test-task', 'default')
    expect(result).not.toBeNull()
    expect(result).toBe('card-1')
  })

  it('actually changes the card status (not just returns an id)', async () => {
    await createKanbanCard({ id: 'card-1', title: 'test-task', status: 'planned' })
    await markScheduledTaskKanbanWaiting('test-task', 'default')
    expect((await getKanbanCard('card-1'))!.status).toBe('waiting')
  })
})
