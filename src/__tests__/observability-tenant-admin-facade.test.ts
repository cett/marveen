// W3-7a: the tenant and admin part of src/db/observability.ts on the async facade.
//  - adminPatchDashboardUser: one conditional UPDATE keeps the last active admin (role change and disabled flag),
//  - deleteTenant: one dbx.tx on the tx handle, the vault file step after the commit, idempotent,
//  - updateTenant: the read, the update and the context drop are one transaction,
//  - createPartnerSender: one statement.
// Real database, one per test; vault.json is replaced by a mock (its own suite is vault.test.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const purge = vi.hoisted(() => ({ fn: vi.fn<(tenantId: string) => number>() }))
const log = vi.hoisted(() => ({ error: vi.fn() }))
vi.mock('../logger.js', async (orig) => {
  const real = await orig<typeof import('../logger.js')>()
  return { ...real, logger: Object.assign(Object.create(real.logger), { error: log.error }) }
})
vi.mock('../web/vault.js', () => ({ purgeSecretsForTenant: (t: string) => purge.fn(t) }))

import {
  createTenant, deleteTenant as deleteTenantRaw, updateTenant, getTenant, provisionDashboardUser,
  adminPatchDashboardUser, countActiveAdmins, createPartnerSender,
} from '../db.js'
import { runAs } from '../db/context.js'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import { refuseWrite } from './helpers/refuse-write.js'
import { raceOnLockedRow } from './helpers/pg-row-race.js'

const { dbx } = useTestDb()

// The caller is the admin route: the approvals trigger lets only a privileged context reject a pending approval.
const deleteTenant = (tenantId: string) => runAs.admin('http-admin', () => deleteTenantRaw(tenantId))

beforeEach(() => {
  purge.fn.mockReset()
  purge.fn.mockReturnValue(0)
})
afterEach(() => { vi.restoreAllMocks() })

async function role(id: number): Promise<{ role: string; disabled: number }> {
  return (await dbx.get('SELECT role, disabled FROM dashboard_users WHERE id = ?', id)) as { role: string; disabled: number }
}

/** Records the SQL of every facade (dbx) statement from now on. */
function spyFacade(): string[] {
  const seen: string[] = []
  for (const m of ['get', 'run', 'all'] as const) {
    const real = dbx[m].bind(dbx) as (...a: unknown[]) => Promise<unknown>
    vi.spyOn(dbx, m).mockImplementation((async (sql: string, ...a: unknown[]) => {
      seen.push(sql.replace(/\s+/g, ' ').trim())
      return real(sql, ...a)
    }) as never)
  }
  return seen
}

/**
 * Records the SQL of every statement run on the transaction handle of dbx.tx from now on. The handle is wrapped, not replaced:
 * each statement still runs on the real handle (the lock, the guarded UPDATE, and any read on the same handle are recorded).
 */
function spyTx(): string[] {
  const seen: string[] = []
  const realTx = dbx.tx.bind(dbx) as unknown as (fn: (tx: Record<string, unknown>) => Promise<unknown>, opts?: unknown) => Promise<unknown>
  vi.spyOn(dbx, 'tx').mockImplementation(((fn: (tx: Record<string, unknown>) => Promise<unknown>, opts?: unknown) =>
    realTx((tx) => {
      const rec = Object.create(tx) as Record<string, unknown>
      for (const m of ['get', 'run', 'all'] as const) {
        const real = (tx[m] as (...a: unknown[]) => Promise<unknown>).bind(tx)
        rec[m] = (sql: string, ...a: unknown[]) => {
          seen.push(sql.replace(/\s+/g, ' ').trim())
          return real(sql, ...a)
        }
      }
      return fn(rec)
    }, opts)) as never)
  return seen
}

/** Holds the row of one admin until both patches wait on a lock, so the two are in flight at the same time. */
function raceOnAdmin<T>(id: number, competitors: Array<() => Promise<T>>): Promise<T[]> {
  return raceOnLockedRow('SELECT id FROM dashboard_users WHERE id = ? FOR UPDATE', [id], competitors)
}

/** Text of a 768 float vector literal. */
const VECTOR = `[${new Array(768).fill(0.1).join(',')}]`

async function embedMemory(tenant: string): Promise<number> {
  const id = ((await dbx.get('SELECT id FROM memories WHERE tenant_id = ?', tenant)) as { id: number }).id
  await dbx.run('INSERT INTO memory_embeddings (memory_id, embedding) VALUES (?, ?::vector)', id, VECTOR)
  return id
}

async function embeddings(memoryId: number): Promise<number> {
  return rows('memory_embeddings', 'memory_id', memoryId)
}

describe('adminPatchDashboardUser: the last active admin', () => {
  it('refuses to demote the last active admin and leaves the row as it was', async () => {
    const a = await provisionDashboardUser('only-admin', 'h', 'admin', null)
    const outcome = await adminPatchDashboardUser(a.id, { role: 'viewer', tenant_id: 'default' })
    expect(outcome).toEqual({ status: 'last_admin' })
    expect(await role(a.id)).toEqual({ role: 'admin', disabled: 0 })
  })

  it('refuses to disable the last active admin', async () => {
    const a = await provisionDashboardUser('only-admin', 'h', 'admin', null)
    expect(await adminPatchDashboardUser(a.id, { disabled: true })).toEqual({ status: 'last_admin' })
    expect(await role(a.id)).toEqual({ role: 'admin', disabled: 0 })
  })

  it('a role change and the disabled flag together do not get past the guard either', async () => {
    const a = await provisionDashboardUser('only-admin', 'h', 'admin', null)
    expect(await adminPatchDashboardUser(a.id, { role: 'viewer', disabled: true, email: 'x@y.z' })).toEqual({ status: 'last_admin' })
    expect(await role(a.id)).toEqual({ role: 'admin', disabled: 0 })
    // the refused statement wrote nothing at all, not even the other fields
    expect(((await dbx.get('SELECT email FROM dashboard_users WHERE id = ?', a.id)) as { email: string | null }).email).toBeNull()
  })

  it('demotes an admin while another active admin remains', async () => {
    const a = await provisionDashboardUser('admin-a', 'h', 'admin', null)
    await provisionDashboardUser('admin-b', 'h', 'admin', null)
    const outcome = await adminPatchDashboardUser(a.id, { role: 'viewer' })
    expect(outcome.status).toBe('updated')
    expect((await role(a.id)).role).toBe('viewer')
    expect(await countActiveAdmins()).toBe(1)
  })

  it('two concurrent demotions of the two remaining admins: exactly one succeeds', async () => {
    const a = await provisionDashboardUser('admin-a', 'h', 'admin', null)
    const b = await provisionDashboardUser('admin-b', 'h', 'admin', null)
    const outcomes = await raceOnAdmin(a.id, [
      () => adminPatchDashboardUser(a.id, { role: 'viewer' }),
      () => adminPatchDashboardUser(b.id, { role: 'viewer' }),
    ])
    expect(outcomes.map((o) => o.status).sort()).toEqual(['last_admin', 'updated'])
    expect(await countActiveAdmins()).toBe(1)
  })

  it('a concurrent disable and a concurrent demotion of the two admins: exactly one succeeds', async () => {
    const a = await provisionDashboardUser('admin-a', 'h', 'admin', null)
    const b = await provisionDashboardUser('admin-b', 'h', 'admin', null)
    const outcomes = await raceOnAdmin(a.id, [
      () => adminPatchDashboardUser(a.id, { disabled: true }),
      () => adminPatchDashboardUser(b.id, { role: 'viewer' }),
    ])
    expect(outcomes.map((o) => o.status).sort()).toEqual(['last_admin', 'updated'])
    expect(await countActiveAdmins()).toBe(1)
  })

  it('does not refuse a patch that keeps the admin an active admin (email, role admin again, enabling)', async () => {
    const a = await provisionDashboardUser('only-admin', 'h', 'admin', null)
    expect((await adminPatchDashboardUser(a.id, { email: 'a@b.c' })).status).toBe('updated')
    expect((await adminPatchDashboardUser(a.id, { role: 'admin', display_name: 'A' })).status).toBe('updated')
    expect((await adminPatchDashboardUser(a.id, { disabled: false })).status).toBe('updated')
    expect(await role(a.id)).toEqual({ role: 'admin', disabled: 0 })
  })

  it('a disabled admin is not counted: it can be demoted while one active admin remains, and the active one stays protected', async () => {
    const active = await provisionDashboardUser('admin-on', 'h', 'admin', null)
    const off = await provisionDashboardUser('admin-off', 'h', 'admin', null)
    await dbx.run('UPDATE dashboard_users SET disabled = 1 WHERE id = ?', off.id)
    expect((await adminPatchDashboardUser(off.id, { role: 'viewer' })).status).toBe('updated')
    expect(await adminPatchDashboardUser(active.id, { role: 'viewer' })).toEqual({ status: 'last_admin' })
  })

  it('answers not_found for a missing id, not last_admin', async () => {
    await provisionDashboardUser('only-admin', 'h', 'admin', null)
    expect(await adminPatchDashboardUser(424242, { role: 'viewer' })).toEqual({ status: 'not_found' })
  })

  it('a patch that keeps the admin set is one statement on the facade: the update with RETURNING (no lock, no read of the old row, nothing on a transaction)', async () => {
    const a = await provisionDashboardUser('admin-a', 'h', 'admin', null)
    await provisionDashboardUser('admin-b', 'h', 'admin', null)
    const seen = spyFacade()
    const txSeen = spyTx()
    await adminPatchDashboardUser(a.id, { email: 'a@b.c' })
    expect(txSeen).toHaveLength(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(/^UPDATE dashboard_users SET .* RETURNING \*$/)
  })

  it('a guarded patch (role or disabled of an admin) is exactly two statements on its transaction handle: the admin lock, then the one guarded UPDATE ... RETURNING; no read of the old row in between, none on the facade', async () => {
    const a = await provisionDashboardUser('admin-a', 'h', 'admin', null)
    await provisionDashboardUser('admin-b', 'h', 'admin', null)
    const seen = spyFacade()
    const txSeen = spyTx()
    expect((await adminPatchDashboardUser(a.id, { role: 'viewer' })).status).toBe('updated')
    expect(seen).toHaveLength(0)
    expect(txSeen).toHaveLength(2)
    expect(txSeen[0]).toMatch(/^SELECT id FROM dashboard_users WHERE id = \? OR \(role = 'admin' AND disabled = 0\) ORDER BY id( FOR UPDATE)?$/)
    expect(txSeen[1]).toMatch(/^UPDATE dashboard_users SET .* WHERE id = \? AND NOT \(.* RETURNING \*$/)
  })
})

async function seedTenantRows(tenant: string): Promise<void> {
  await dbx.run("INSERT INTO dashboard_users (username, password_hash, role, tenant_id, created_at, updated_at) VALUES (?, 'h', 'viewer', ?, 0, 0)", `u-${tenant}`, tenant)
  await dbx.run("INSERT INTO partner_senders (sender_id, tenant_id, display_name, created_by) VALUES (?, ?, 'S', 'x')", `s-${tenant}`, tenant)
  await dbx.run("INSERT INTO approvals (id, agent_id, category, action_description, status, tenant_id, requested_at) VALUES (?, 'agent-a', 'cat', 'do', 'pending', ?, 1)", `ap-${tenant}`, tenant)
  await dbx.run("INSERT INTO approval_events (approval_id, tenant_id, event, created_at) VALUES (?, ?, 'consumed', 0)", `ap-${tenant}`, tenant)
  await dbx.run("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES (?, 't', 'planned', 'normal', 0, 0, ?)", `kc-${tenant}`, tenant)
  await dbx.run("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES (?, 'a', 'c', 0)", `kc-${tenant}`)
  await dbx.run("INSERT INTO memories (chat_id, content, sector, salience, category, agent_id, auto_generated, created_at, accessed_at, tenant_id) VALUES ('c', ?, 'semantic', 1, 'warm', 'agent-a', 0, 0, 0, ?)", `m-${tenant}`, tenant)
}

async function rows(table: string, column: string, value: string | number): Promise<number> {
  return ((await dbx.get(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, value)) as { n: number }).n
}

describe('deleteTenant: one transaction on the tx handle', () => {
  it('every SQL statement of the delete runs on the tx handle: none goes through the facade', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    const seen = spyFacade()
    await deleteTenant('gone')
    // The one statement outside the transaction is the agent_settings cache load, awaited AFTER the commit (database
    // first, then the cache): exactly once, and last. Anything else on the facade is a statement that escaped the tx handle.
    const CACHE_LOAD = 'SELECT agent_id, setting_key, setting_value, tenant_id, updated_at FROM agent_settings'
    expect(seen.filter((s) => s !== CACHE_LOAD)).toEqual([])
    expect(seen.filter((s) => s === CACHE_LOAD)).toHaveLength(1)
    expect(seen[seen.length - 1]).toBe(CACHE_LOAD)
    expect(await rows('dashboard_users', 'tenant_id', 'gone')).toBe(0)
  })

  it('deletes the kanban children of its cards explicitly (not only through the foreign-key cascade)', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    await dbx.run("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lb', 'l', '#fff', 0, 'gone')")
    await dbx.run("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('kc-gone', 'lb', 0)")
    // a link with a label of another tenant: only the delete by card removes it, not the delete by label
    await dbx.run("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lb-other', 'o', '#fff', 0, 'default')")
    await dbx.run("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('kc-gone', 'lb-other', 0)")
    // the cascade would mask a missing explicit delete
    await testDdl(dbx, `ALTER TABLE kanban_card_labels DROP CONSTRAINT kanban_card_labels_card_id_fkey;
      ALTER TABLE kanban_comments DROP CONSTRAINT kanban_comments_card_id_fkey`)
    await deleteTenant('gone')
    expect(await rows('kanban_comments', 'card_id', 'kc-gone')).toBe(0)
    expect(await rows('kanban_card_labels', 'card_id', 'kc-gone')).toBe(0)
    expect(await rows('kanban_cards', 'tenant_id', 'gone')).toBe(0)
  })

  it('a failure on the last statement rolls everything back: approvals still pending, rows still there, no file step', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    await refuseWrite(dbx, { name: 'tenant_delete_blocked', table: 'tenants', event: 'DELETE', message: 'blocked' })
    await expect(deleteTenant('gone')).rejects.toThrow(/blocked/)
    expect(await getTenant('gone')).toBeDefined()
    expect(await rows('dashboard_users', 'tenant_id', 'gone')).toBe(1)
    expect(await rows('partner_senders', 'tenant_id', 'gone')).toBe(1)
    expect(await rows('approvals', 'tenant_id', 'gone')).toBe(1)
    expect(await rows('approval_events', 'tenant_id', 'gone')).toBe(1)
    expect(await rows('kanban_cards', 'tenant_id', 'gone')).toBe(1)
    expect(await rows('kanban_comments', 'card_id', 'kc-gone')).toBe(1)
    expect(await rows('memories', 'tenant_id', 'gone')).toBe(1)
    // the reject statement of step 1 was rolled back with the rest: the approval is still pending
    expect(((await dbx.get("SELECT status FROM approvals WHERE id = 'ap-gone'")) as { status: string }).status).toBe('pending')
    expect(purge.fn).not.toHaveBeenCalled()
  })

  it('the rows of the other tenants are untouched, their pending approvals stay pending', async () => {
    await createTenant('gone', 'Gone')
    await createTenant('sibling', 'Sibling')
    await seedTenantRows('gone')
    await seedTenantRows('sibling')
    await deleteTenant('gone')
    expect(await rows('approvals', 'tenant_id', 'gone')).toBe(0)
    expect(await rows('approvals', 'tenant_id', 'sibling')).toBe(1)
    expect(await rows('approval_events', 'tenant_id', 'sibling')).toBe(1)
    expect(((await dbx.get("SELECT status FROM approvals WHERE id = 'ap-sibling'")) as { status: string }).status).toBe('pending')
    expect(await rows('dashboard_users', 'tenant_id', 'sibling')).toBe(1)
    expect(await rows('kanban_comments', 'card_id', 'kc-sibling')).toBe(1)
    expect(await rows('memories', 'tenant_id', 'sibling')).toBe(1)
    expect(await getTenant('sibling')).toBeDefined()
  })

  it('rejects the pending approvals BEFORE it deletes them (a delete trigger sees status rejected)', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    await testDdl(dbx, `CREATE TABLE approval_probe (status TEXT);
      CREATE FUNCTION approval_probe_ins() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN INSERT INTO approval_probe (status) VALUES (OLD.status); RETURN OLD; END $fn$;
      CREATE TRIGGER approval_probe_ins BEFORE DELETE ON approvals FOR EACH ROW EXECUTE FUNCTION approval_probe_ins()`, { tables: ['approval_probe'] })
    await deleteTenant('gone')
    expect(await dbx.all('SELECT status FROM approval_probe')).toEqual([{ status: 'rejected' }])
  })

  it('drops the memory rows and their embeddings in the same transaction (rollback brings both back)', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    const id = await embedMemory('gone')
    await refuseWrite(dbx, { name: 'tenant_delete_blocked', table: 'tenants', event: 'DELETE', message: 'blocked' })
    await expect(deleteTenant('gone')).rejects.toThrow(/blocked/)
    expect(await embeddings(id)).toBe(1)
  })

  // The tenant scoping of the workspace delete: a flipped (<>) or widened (OR 1=1) predicate would drop the sibling's
  // rows, so the sibling needs its own documents and embeddings to lose.
  it('drops the workspace docs and their embeddings of the deleted tenant only: the sibling keeps both', async () => {
    await createTenant('gone', 'Gone')
    await createTenant('sibling', 'Sibling')
    for (const tenant of ['gone', 'sibling']) {
      for (const n of [1, 2]) {
        const id = `wd-${tenant}-${n}`
        await dbx.run("INSERT INTO workspace_docs (id, agent_id, tenant_id, doc_key, title, content, content_type, type, size_bytes, created_at, updated_at, last_accessed_at) VALUES (?, ?, ?, ?, 't', 'c', 'text', 'notes', 1, 0, 0, 0)", id, `agent-${tenant}`, tenant, `notes/${tenant}-${n}`)
        await dbx.run('INSERT INTO workspace_doc_embeddings (doc_id, embedding) VALUES (?, ?::vector)', id, VECTOR)
      }
    }
    const docEmbeddings = async (tenant: string) =>
      ((await dbx.get('SELECT COUNT(*) AS n FROM workspace_doc_embeddings WHERE doc_id LIKE ?', `wd-${tenant}-%`)) as { n: number }).n
    expect(await rows('workspace_docs', 'tenant_id', 'gone')).toBe(2)
    expect(await docEmbeddings('gone')).toBe(2)
    await deleteTenant('gone')
    expect(await rows('workspace_docs', 'tenant_id', 'gone')).toBe(0)
    expect(await docEmbeddings('gone')).toBe(0)
    expect(await rows('workspace_docs', 'tenant_id', 'sibling')).toBe(2)
    expect(await docEmbeddings('sibling')).toBe(2)
  })
})

describe('deleteTenant: the vault file step', () => {
  it('runs once, after the commit: no transaction open, the tenant row already gone', async () => {
    await createTenant('gone', 'Gone')
    let openTx = 0
    const realTx = dbx.tx.bind(dbx)
    vi.spyOn(dbx, 'tx').mockImplementation(((fn: never, o: never) => { openTx++; return realTx(fn, o).finally(() => { openTx-- }) }) as never)
    const seenAtPurge: Array<{ inTransaction: boolean; tenantRows: Promise<number>; arg: string }> = []
    purge.fn.mockImplementation((t: string) => {
      // the query is sent here, from outside the delete: it reads what another connection sees at this moment
      seenAtPurge.push({ inTransaction: openTx > 0, tenantRows: rows('tenants', 'id', 'gone'), arg: t })
      return 3
    })
    const result = await deleteTenant('gone')
    expect(seenAtPurge.map(({ inTransaction, arg }) => ({ inTransaction, arg }))).toEqual([{ inTransaction: false, arg: 'gone' }])
    expect(await seenAtPurge[0].tenantRows).toBe(0)
    expect(result.secretsDeleted).toBe(3)
  })

  it('a vault failure after the commit rejects with the file error, the SQL part stays committed, a second call purges again', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    purge.fn.mockImplementationOnce(() => { throw new Error('vault write failed') })
    await expect(deleteTenant('gone')).rejects.toThrow('vault write failed')
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'gone' }), expect.stringContaining('repeat the delete'))
    expect(await getTenant('gone')).toBeUndefined()
    expect(await rows('dashboard_users', 'tenant_id', 'gone')).toBe(0)

    purge.fn.mockReturnValueOnce(2)
    const second = await deleteTenant('gone')
    expect(purge.fn).toHaveBeenCalledTimes(2)
    expect(second.secretsDeleted).toBe(2)
    expect(second.memoriesDeleted).toBe(0)
  })

  it('the vault error carries the committed part, so the caller can still remove the schedule mirrors', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    await dbx.run("INSERT INTO schedules (id, prompt, schedule, agent, tenant_id) VALUES ('job-gone', 'p', '* * * * *', 'agent-a', 'gone')")
    purge.fn.mockImplementationOnce(() => { throw new Error('vault write failed') })
    const err = await deleteTenant('gone').catch((e: unknown) => e) as Error & { tenantDeleteSqlResult?: { memoriesDeleted: number; scheduleNames: string[] } }
    expect(err.message).toBe('vault write failed')
    expect(err.tenantDeleteSqlResult).toMatchObject({ memoriesDeleted: 1, scheduleNames: ['job-gone'] })
    // the repeat finds no schedule rows any more: the names are only on the first error
    purge.fn.mockReturnValueOnce(0)
    expect((await deleteTenant('gone')).scheduleNames).toEqual([])
  })

  it('two concurrent deletes of the same tenant both resolve; the rows are counted once', async () => {
    await createTenant('gone', 'Gone')
    await seedTenantRows('gone')
    // the pending approval is the first row both deletes write
    const results = await raceOnLockedRow("SELECT id FROM approvals WHERE id = ? FOR UPDATE", ['ap-gone'], [() => deleteTenant('gone'), () => deleteTenant('gone')])
    expect(results.map((r) => r.memoriesDeleted).sort()).toEqual([0, 1])
    expect(await getTenant('gone')).toBeUndefined()
  })

  it('refuses the default tenant before it touches anything', async () => {
    await expect(deleteTenant('default')).rejects.toThrow('Cannot delete the default tenant')
    expect(purge.fn).not.toHaveBeenCalled()
  })
})

describe('updateTenant: one transaction', () => {
  it('a failure of the context drop rolls the tenant update back', async () => {
    await createTenant('acme', 'Acme')
    await dbx.run("INSERT INTO agent_tenant_context (agent_id, tenant_id, status) VALUES ('a', 'acme', 'bound')")
    await refuseWrite(dbx, { name: 'ctx_delete_blocked', table: 'agent_tenant_context', event: 'DELETE', message: 'blocked' })
    await expect(updateTenant('acme', { disabled: true })).rejects.toThrow(/blocked/)
    expect((await getTenant('acme'))?.disabled_at).toBeNull()
    expect(await rows('agent_tenant_context', 'tenant_id', 'acme')).toBe(1)
  })

  it('reads, updates and drops the context on the tx handle: nothing goes through the facade', async () => {
    await createTenant('acme', 'Acme')
    const seen = spyFacade()
    await updateTenant('acme', { main_agent_id: 'lead', disabled: true })
    expect(seen).toEqual([])
  })

  it('answers null for a missing tenant and returns the row of an empty patch without writing', async () => {
    expect(await updateTenant('nope', { display_name: 'x' })).toBeNull()
    await createTenant('acme', 'Acme')
    const before = await dbx.get("SELECT * FROM tenants WHERE id = 'acme'")
    expect(await updateTenant('acme', {})).toEqual(before)
  })
})

describe('createPartnerSender', () => {
  beforeEach(async () => { await createTenant('pt', 'Partner') })

  it('is one statement and returns the row it wrote', async () => {
    const seen = spyFacade()
    const row = await createPartnerSender('s1', 'pt', 'Sender', 'alice')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatch(/^INSERT INTO partner_senders .* RETURNING /)
    expect(row).toMatchObject({ sender_id: 's1', tenant_id: 'pt', display_name: 'Sender', created_by: 'alice', disabled_at: null })
    expect(typeof row.created_at).toBe('number')
  })

  it('a duplicate key rejects with the constraint error', async () => {
    await createPartnerSender('s1', 'pt', 'Sender', 'alice')
    await expect(createPartnerSender('s1', 'pt', 'Again', 'bob')).rejects.toThrow(/UNIQUE|constraint/i)
  })
})
