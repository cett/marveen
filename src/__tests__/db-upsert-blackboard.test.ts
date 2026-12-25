import { describe, it, expect } from 'vitest'
import { upsertBlackboard, findBlackboardRowByAgent, listBlackboardHistory } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

// Test upsertBlackboard against the real exported function on a fresh database per case (useTestDb, PostgreSQL only:
// PORTED). This is the guard that mocked-route tests cannot provide: if the change-detection or history-write logic
// inside upsertBlackboard is broken, these tests catch it even when route-level mocks are all green.

useTestDb()

describe('upsertBlackboard: no-op guard', () => {
  it('does not write a history row when the same values are posted twice', async () => {
    await upsertBlackboard('agent-a', { status: 'active', summary: 'task-x', task_ref: null })
    await upsertBlackboard('agent-a', { status: 'active', summary: 'task-x', task_ref: null })

    const history = await listBlackboardHistory({ agent_id: 'agent-a' })
    // Only the first insert should create a history entry; the second is a no-op.
    expect(history).toHaveLength(1)
    expect((history[0] as { status: string }).status).toBe('active')
  })

  it('writes a history row when status changes from active to done', async () => {
    await upsertBlackboard('agent-a', { status: 'active', summary: 'task-x', task_ref: null })
    await upsertBlackboard('agent-a', { status: 'done',   summary: 'task-x', task_ref: null })

    const history = await listBlackboardHistory({ agent_id: 'agent-a' })
    expect(history).toHaveLength(2)
    const statuses = (history as { status: string }[]).map(r => r.status).sort()
    expect(statuses).toEqual(['active', 'done'])
  })

  it('writes a history row when summary changes', async () => {
    await upsertBlackboard('agent-a', { status: 'active', summary: 'old summary', task_ref: null })
    await upsertBlackboard('agent-a', { status: 'active', summary: 'new summary', task_ref: null })

    const history = await listBlackboardHistory({ agent_id: 'agent-a' })
    expect(history).toHaveLength(2)
    const summaries = (history as { summary: string }[]).map(r => r.summary).sort()
    expect(summaries).toEqual(['new summary', 'old summary'])
  })

  it('writes a history row when task_ref changes', async () => {
    await upsertBlackboard('agent-a', { status: 'active', summary: 'task-x', task_ref: null })
    await upsertBlackboard('agent-a', { status: 'active', summary: 'task-x', task_ref: 'card-001' })

    const history = await listBlackboardHistory({ agent_id: 'agent-a' })
    expect(history).toHaveLength(2)
  })

  it('keeps current row status after a no-op upsert', async () => {
    await upsertBlackboard('agent-a', { status: 'blocked', summary: 'stuck on X', task_ref: null })
    await upsertBlackboard('agent-a', { status: 'blocked', summary: 'stuck on X', task_ref: null })

    const row = await findBlackboardRowByAgent('agent-a')
    expect(row?.status).toBe('blocked')
    expect(row?.summary).toBe('stuck on X')
  })
})

describe('upsertBlackboard: snapshot guard (schedule-runner done-write protection)', () => {
  it('done is written when current row matches the active snapshot', async () => {
    const row = await upsertBlackboard('agent-b', { status: 'active', summary: 'heartbeat-daily', task_ref: null })
    const snapshot = { status: row.status, summary: row.summary, task_ref: row.task_ref ?? null }

    const cur = (await findBlackboardRowByAgent('agent-b'))!
    const unchanged =
      cur.status === snapshot.status &&
      cur.summary === snapshot.summary &&
      (cur.task_ref ?? null) === snapshot.task_ref

    expect(unchanged).toBe(true)

    // Runner would write done here -- verify it lands and creates a history entry.
    await upsertBlackboard('agent-b', { status: 'done', summary: 'heartbeat-daily', task_ref: null })
    const history = await listBlackboardHistory({ agent_id: 'agent-b' }) as { status: string }[]
    expect(history).toHaveLength(2)
    expect(history.map(r => r.status).sort()).toEqual(['active', 'done'])
  })

  it('done write preserves a non-null task_ref from the active snapshot', async () => {
    // Active row starts with a real kanban card ref. The runner snapshots it, then
    // writes done passing task_ref from the snapshot. Without the fix the done call
    // had no task_ref argument and the column silently became null.
    const row = await upsertBlackboard('agent-b', { status: 'active', summary: 'kanban-task', task_ref: 'card-abc' })
    expect(row.task_ref).toBe('card-abc')

    // Simulate runner done write with task_ref preserved from snapshot.
    const doneRow = await upsertBlackboard('agent-b', { status: 'done', summary: 'kanban-task', task_ref: row.task_ref ?? null })
    expect(doneRow.task_ref).toBe('card-abc')

    // Verify the live row also carries the value (not just the return value).
    const cur = (await findBlackboardRowByAgent('agent-b'))!
    expect(cur.task_ref).toBe('card-abc')
    expect(cur.status).toBe('done')
  })

  it('done is NOT written when agent changed status to blocked mid-run', async () => {
    const row = await upsertBlackboard('agent-b', { status: 'active', summary: 'heartbeat-daily', task_ref: null })
    const snapshot = { status: row.status, summary: row.summary, task_ref: row.task_ref ?? null }

    // Agent switches to blocked while task is running.
    await upsertBlackboard('agent-b', { status: 'blocked', summary: 'waiting for external API', task_ref: null })

    const cur = (await findBlackboardRowByAgent('agent-b'))!
    const unchanged =
      cur.status === snapshot.status &&
      cur.summary === snapshot.summary &&
      (cur.task_ref ?? null) === snapshot.task_ref

    // Snapshot mismatch -- runner must skip the done write.
    expect(unchanged).toBe(false)
    expect(cur.status).toBe('blocked')

    // The history should have active and blocked entries; done must NOT appear.
    const history = await listBlackboardHistory({ agent_id: 'agent-b' }) as { status: string }[]
    expect(history.map(r => r.status).sort()).toEqual(['active', 'blocked'])
  })
})

describe('upsertBlackboard blocked_by/blocked_reason/resolved_by', () => {
  it('persists blocked_by/blocked_reason on the live row while status=blocked', async () => {
    const row = await upsertBlackboard('agent-c', {
      status: 'blocked', summary: 'stuck', task_ref: null, blocked_by: 'agent-d', blocked_reason: 'waiting on PR review',
    })
    expect(row.blocked_by).toBe('agent-d')
    expect(row.blocked_reason).toBe('waiting on PR review')
    const cur = (await findBlackboardRowByAgent('agent-c'))!
    expect(cur.blocked_by).toBe('agent-d')
    expect(cur.blocked_reason).toBe('waiting on PR review')
  })

  it('ignores blocked_by/blocked_reason when status is not blocked', async () => {
    const row = await upsertBlackboard('agent-c', {
      status: 'active', summary: 'working', task_ref: null, blocked_by: 'agent-d', blocked_reason: 'should not stick',
    })
    expect(row.blocked_by).toBeNull()
    expect(row.blocked_reason).toBeNull()
  })

  it('clears blocked_by/blocked_reason on the live row when moving out of blocked, and stamps resolved_by in history', async () => {
    await upsertBlackboard('agent-c', { status: 'blocked', summary: 'stuck', task_ref: null, blocked_by: 'agent-d', blocked_reason: 'waiting on review' })
    const resolved = await upsertBlackboard('agent-c', { status: 'active', summary: 'unstuck', task_ref: null, resolved_by: 'agent-e' })

    expect(resolved.blocked_by).toBeNull()
    expect(resolved.blocked_reason).toBeNull()

    const history = await listBlackboardHistory({ agent_id: 'agent-c' }) as { status: string; blocked_by: string | null; resolved_by: string | null }[]
    const blockedEntry = history.find(h => h.status === 'blocked')!
    const activeEntry = history.find(h => h.status === 'active')!
    expect(blockedEntry.blocked_by).toBe('agent-d')
    expect(blockedEntry.resolved_by).toBeNull()
    expect(activeEntry.resolved_by).toBe('agent-e')
  })

  it('does not stamp resolved_by when the row was never blocked to begin with', async () => {
    await upsertBlackboard('agent-c', { status: 'active', summary: 'task-x', task_ref: null })
    await upsertBlackboard('agent-c', { status: 'done', summary: 'task-x', task_ref: null, resolved_by: 'agent-e' })

    const history = await listBlackboardHistory({ agent_id: 'agent-c' }) as { status: string; resolved_by: string | null }[]
    expect(history.every(h => h.resolved_by === null)).toBe(true)
  })
})

