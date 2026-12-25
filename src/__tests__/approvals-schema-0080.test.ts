// The human-only and consume columns on approvals, autonomy_categories.human_only, the approval_events
// journal, and the DB functions that read and write them. The decisions that use them (who may decide a
// human-only row, the consume step) are later steps; this pins the schema and the storage layer only.
// Runs on PostgreSQL (PORTED): the schema cells read the catalog of the migrated database.
import { describe, it, expect } from 'vitest'
import { createApproval, getApproval, resolveApproval, recordApprovalEvent, listApprovalEvents } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { asAdmin } from './helpers/as-admin.js'

const { dbx } = useTestDb()

type Column = { type: string; notnull: boolean; dflt: string | null }

async function columns(table: string): Promise<Record<string, Column>> {
  const rows = (await dbx.all(
    `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt
       FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?
      ORDER BY ordinal_position`,
    table,
  )) as { name: string; type: string; nullable: string; dflt: string | null }[]
  return Object.fromEntries(rows.map((r) => [r.name, { type: r.type, notnull: r.nullable === 'NO', dflt: r.dflt }]))
}

/** The definitions of the CHECK constraints of a table. */
async function checks(table: string): Promise<string[]> {
  const rows = (await dbx.all(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = ?::regclass AND contype = 'c'",
    table,
  )) as { def: string }[]
  return rows.map((r) => r.def)
}

describe('the approvals schema', () => {
  it('approvals carries the human-only, resolver-path, content-hash and consume columns', async () => {
    const c = await columns('approvals')
    expect(c.human_only).toMatchObject({ type: 'smallint', notnull: true, dflt: '0' })
    expect(c.resolved_via.type).toBe('text')
    expect(c.content_hash.type).toBe('text')
    expect(c.consumed_at.type).toBe('bigint')
    expect(c.consumed_by.type).toBe('text')
    expect(c.consumed_ref.type).toBe('text')
  })

  it('autonomy_categories carries human_only, off for every seeded category', async () => {
    expect((await columns('autonomy_categories')).human_only).toMatchObject({ type: 'smallint', notnull: true, dflt: '0' })
    const all = (await dbx.get('SELECT COUNT(*) AS n FROM autonomy_categories')) as { n: number }
    expect(all.n).toBeGreaterThan(0)
    const on = (await dbx.get('SELECT COUNT(*) AS n FROM autonomy_categories WHERE human_only != 0')) as { n: number }
    expect(on.n).toBe(0)
  })

  it('approval_events exists with a tenant column and no CHECK on the event kind', async () => {
    const c = await columns('approval_events')
    expect(Object.keys(c)).toEqual(['id', 'approval_id', 'tenant_id', 'event', 'reason', 'actor', 'ref', 'created_at', 'trace_id', 'span_id'])
    expect(c.tenant_id.dflt).toBe("'default'::text")
    expect(await checks('approval_events')).toEqual([])
    // the query does see CHECK constraints: approvals has them
    expect(await checks('approvals')).not.toEqual([])
  })

  it('has the lookup indexes', async () => {
    const names = ((await dbx.all('SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()')) as { indexname: string }[])
      .map((r) => r.indexname)
    expect(names).toContain('idx_approval_events_approval')
    expect(names).toContain('idx_approvals_category_hash')
  })
})

describe('createApproval / getApproval / resolveApproval with the new columns', () => {
  const base = { id: 'ap-1', agent_id: 'worker', category: 'email_send', action_description: 'send a mail' }
  const HASH = 'a'.repeat(64)

  it('an approval made without the new fields has them off / empty', async () => {
    const made = await createApproval(base)
    expect(made).toMatchObject({ human_only: 0, resolved_via: null, content_hash: null, consumed_at: null, consumed_by: null, consumed_ref: null })
    expect(await getApproval('ap-1')).toMatchObject({ human_only: 0, content_hash: null, consumed_at: null })
  })

  it('stores the human-only snapshot and the content hash, and returns them from both calls', async () => {
    const made = await createApproval({ ...base, human_only: true, content_hash: HASH })
    expect(made).toMatchObject({ human_only: 1, content_hash: HASH })
    expect(await getApproval('ap-1')).toMatchObject({ human_only: 1, content_hash: HASH, consumed_at: null })
  })

  it('resolveApproval records how the decision arrived, and keeps it NULL when the caller says nothing', async () => {
    await createApproval(base)
    await createApproval({ ...base, id: 'ap-2' })
    expect(await asAdmin(() => resolveApproval('ap-1', 'approved', 'human:session:owner', null, 'dashboard_session'))).toBe(true)
    expect(await asAdmin(() => resolveApproval('ap-2', 'rejected', 'someone'))).toBe(true)
    expect(await getApproval('ap-1')).toMatchObject({ status: 'approved', resolved_by: 'human:session:owner', resolved_via: 'dashboard_session' })
    expect(await getApproval('ap-2')).toMatchObject({ status: 'rejected', resolved_via: null })
  })

  it('a decided approval is not decided twice (the existing guard still holds)', async () => {
    await createApproval(base)
    expect(await asAdmin(() => resolveApproval('ap-1', 'approved', 'a', null, 'bearer'))).toBe(true)
    expect(await asAdmin(() => resolveApproval('ap-1', 'rejected', 'b', null, 'dashboard_session'))).toBe(false)
    expect(await getApproval('ap-1')).toMatchObject({ status: 'approved', resolved_via: 'bearer' })
  })
})

describe('the approval journal', () => {
  it('records events with their tenant and returns them oldest first', async () => {
    await recordApprovalEvent({ approval_id: 'ap-1', event: 'consume_refused', reason: 'hash_mismatch', actor: 'worker', ref: 'req-1', tenant_id: 't-a' })
    await recordApprovalEvent({ approval_id: 'ap-1', event: 'consumed', actor: 'worker' })
    await recordApprovalEvent({ approval_id: 'ap-2', event: 'bearer_denied', reason: 'human_only_category' })
    const events = await listApprovalEvents('ap-1')
    expect(events.map((e) => e.event)).toEqual(['consume_refused', 'consumed'])
    expect(events[0]).toMatchObject({ approval_id: 'ap-1', tenant_id: 't-a', reason: 'hash_mismatch', actor: 'worker', ref: 'req-1' })
    expect(events[1]).toMatchObject({ tenant_id: 'default', reason: null, ref: null })
    expect(typeof events[0].created_at).toBe('number')
    expect(await listApprovalEvents('ap-2')).toHaveLength(1)
    expect(await listApprovalEvents('nope')).toEqual([])
  })
})
