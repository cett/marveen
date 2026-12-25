// Tests for the column-reorder path of moveKanbanCard (orderedIds parameter).
//
// Guards the bug where a dragged card always landed at the bottom of the column
// because only the moved card's sort_order was updated while every other card
// kept its original (potentially conflicting or negative) value.
//
// The fix: when the caller supplies orderedIds (the full column card list in
// desired visual order), moveKanbanCard renumbers ALL cards 0..N in a single
// transaction so the position is stable and unambiguous.

import { describe, it, expect } from 'vitest'
import { createKanbanCard, moveKanbanCard, listKanbanCards, getKanbanCardEvents } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

describe('kanban column reorder via orderedIds', () => {
  it('places the moved card at its target position, not the bottom', async () => {
    // Four cards in 'planned', created in natural order; new cards get an
    // incrementing sort_order from the DB, so card-a=0, card-b=1, card-c=2,
    // card-d=3 initially.
    await createKanbanCard({ id: 'card-a', title: 'Alpha', status: 'planned' })
    await createKanbanCard({ id: 'card-b', title: 'Beta',  status: 'planned' })
    await createKanbanCard({ id: 'card-c', title: 'Gamma', status: 'planned' })
    await createKanbanCard({ id: 'card-d', title: 'Delta', status: 'planned' })
    // a card of another column is not part of the renumbering
    await createKanbanCard({ id: 'card-w', title: 'Elsewhere', status: 'waiting' })
    await moveKanbanCard('card-w', 'waiting', 7)

    // Move card-d from position 3 to position 1 (between card-a and card-b).
    // The frontend sends the full target-column order after the DOM reposition.
    const orderedIds = ['card-a', 'card-d', 'card-b', 'card-c']
    const moved = await moveKanbanCard('card-d', 'planned', 1, undefined, orderedIds)
    expect(moved).toBe(true)

    const cards = (await listKanbanCards()).filter(c => c.status === 'planned')
    cards.sort((a, b) => a.sort_order - b.sort_order)
    expect(cards.map(c => c.id)).toEqual(['card-a', 'card-d', 'card-b', 'card-c'])
    // sort_orders must be 0..N -- no gaps, no conflicts
    expect(cards.map(c => c.sort_order)).toEqual([0, 1, 2, 3])
    expect((await listKanbanCards()).find(c => c.id === 'card-w')).toMatchObject({ status: 'waiting', sort_order: 7 })
  })

  it('works when cards have negative sort_orders (new-card MIN-1 pattern)', async () => {
    // Simulate the real-world state: cards created via /api/kanban get
    // sort_order = MAX(sort_order)+1, which starts at -1 when no cards exist.
    // This used to cause moved cards to always land at the bottom.
    await createKanbanCard({ id: 'card-x', title: 'X' })
    await createKanbanCard({ id: 'card-y', title: 'Y' })
    // Force negative sort_orders to replicate the bug environment
    await moveKanbanCard('card-x', 'planned', -2)
    await moveKanbanCard('card-y', 'planned', -1)

    // Move card-y to the top (before card-x)
    const orderedIds = ['card-y', 'card-x']
    await moveKanbanCard('card-y', 'planned', 0, undefined, orderedIds)

    const cards = (await listKanbanCards()).filter(c => c.status === 'planned')
    cards.sort((a, b) => a.sort_order - b.sort_order)
    expect(cards.map(c => c.id)).toEqual(['card-y', 'card-x'])
    expect(cards.map(c => c.sort_order)).toEqual([0, 1])
  })

  it('cross-column move with orderedIds changes status and positions correctly', async () => {
    await createKanbanCard({ id: 'card-1', title: 'One',   status: 'planned' })
    await createKanbanCard({ id: 'card-2', title: 'Two',   status: 'planned' })
    await createKanbanCard({ id: 'card-3', title: 'Three', status: 'in_progress' })

    // Move card-1 to in_progress, between card-3 (existing) and nothing
    const orderedIds = ['card-3', 'card-1']
    const moved = await moveKanbanCard('card-1', 'in_progress', 1, 'tester', orderedIds)
    expect(moved).toBe(true)

    const ipCards = (await listKanbanCards()).filter(c => c.status === 'in_progress')
    ipCards.sort((a, b) => a.sort_order - b.sort_order)
    expect(ipCards.map(c => c.id)).toEqual(['card-3', 'card-1'])
    expect(ipCards.map(c => c.sort_order)).toEqual([0, 1])
  })

  it('records audit event on cross-column move but not on same-column reorder', async () => {
    await createKanbanCard({ id: 'card-audit', title: 'Audited', status: 'planned' })
    await createKanbanCard({ id: 'card-peer',  title: 'Peer',    status: 'planned' })

    // Same-column reorder: no audit event
    await moveKanbanCard('card-audit', 'planned', 1, 'tester', ['card-peer', 'card-audit'])
    expect(await getKanbanCardEvents('card-audit')).toHaveLength(0)

    // Cross-column move: one audit event
    await moveKanbanCard('card-audit', 'in_progress', 0, 'tester', ['card-audit'])
    const events = await getKanbanCardEvents('card-audit')
    expect(events).toHaveLength(1)
    expect(events[0].from_status).toBe('planned')
    expect(events[0].to_status).toBe('in_progress')
  })

  it('legacy path (no orderedIds) still works for backward-compatible callers', async () => {
    await createKanbanCard({ id: 'card-legacy', title: 'Legacy', status: 'planned' })
    const moved = await moveKanbanCard('card-legacy', 'waiting', 0, 'scheduler')
    expect(moved).toBe(true)
    const cards = (await listKanbanCards()).filter(c => c.id === 'card-legacy')
    expect(cards[0].status).toBe('waiting')
    expect(cards[0].sort_order).toBe(0)
  })
})
