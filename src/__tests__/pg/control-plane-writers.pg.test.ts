// The control-plane writer matrix (E0). First half: four authority tables (api_tokens, approvals, egress_allowlist,
// cost_budgets). Second half: vault_bindings, device_keys, tenant_channel_bindings, channel_allowed_chats, partner_senders,
// with own-tenant writes and cross-tenant refusals. Each is crossed with two request contexts (a tenant, an agent of that
// tenant) x INSERT, UPDATE and DELETE where the writers have them. Every cell runs the real
// statement as the APP role under forced row-level security and records the outcome. The expected outcome is what the
// database does TODAY (E0 measures; it does not change policy): every cell is "allowed". A later commit flips named rows to
// "refused" and no other row may change, so a legitimate writer that a policy breaks shows up as a red row here.
// Neutral fixtures only (tenant-a, agent-a). Rows are read through the admin pool.
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAs } from '../../db/context.js'
import { dbx } from '../../db/facade.js'

const TENANT = 'tenant-a'
const AGENT = 'agent-a'
type Ctx = 'tenant' | 'agent'
type Outcome = 'allowed' | string

let db: PgTestDb
let seq = 0
const nextId = (p: string) => `${p}-${++seq}-${randomBytes(3).toString('hex')}`

beforeAll(async () => {
  db = await createPgTestDb()
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a', 'Tenant A', 1) ON CONFLICT DO NOTHING")
  // the import_audit_log rows reference an import source (a foreign key)
  await db.pool.query("INSERT INTO import_sources (id, type, path, created_at, updated_at, tenant_id) VALUES ('src-probe', 'local', 'probe-folder', 1, 1, 'tenant-a') ON CONFLICT DO NOTHING")
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-b', 'Tenant B', 1) ON CONFLICT DO NOTHING")
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

/** The statement as the given request context; the outcome is 'allowed' or 'refused:<SQLSTATE>'. */
async function attempt(ctx: Ctx, sql: string, params: unknown[]): Promise<Outcome> {
  const work = () => dbx.run(sql, ...params)
  const p = ctx === 'tenant' ? runAs.tenant(TENANT, work) : runAs.agent(AGENT, TENANT, work)
  return p.then((): Outcome => 'allowed', (e: any): Outcome => `refused:${e?.code ?? e?.name ?? 'error'}`)
}

const count = async (sql: string, params: unknown[]): Promise<number> =>
  Number((await db.pool.query(sql, params)).rows[0].n)

describe('control-plane writer matrix (E0, first half): every cell is allowed except the rows a later commit names (api_tokens admin writes, E1)', () => {
  // E1 (migration 0011): a write that LEAVES an api_tokens row with role 'admin' is privileged-only. A tenant or an agent
  // context may still write every non-admin row of its own tenant; the privileged contexts (system, admin) write anything.
  describe('api_tokens (E1: an admin row is written by a privileged context only)', () => {
    const adminRowCount = (name: string) => count("SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1 AND role = 'admin'", [name])
    const mkRow = async (prefix: string, role: string) => {
      const name = nextId(prefix)
      const r = await db.pool.query('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, agent_id) VALUES ($1, $2, $3, $4, 1, $5) RETURNING id',
        [randomBytes(32).toString('hex'), name, role, TENANT, role === 'fleet_agent' ? AGENT : null])
      return { id: r.rows[0].id as number, name }
    }

    it.each<Ctx>(['tenant', 'agent'])('INSERT an admin-role token from a %s context: refused (42501), no row', async (ctx) => {
      const name = nextId('probe-token')
      const out = await attempt(ctx, "INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES (?, ?, 'admin', ?, 1)",
        [randomBytes(32).toString('hex'), name, TENANT])
      expect(out).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1', [name])).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a read_only token to admin from a %s context: refused (42501), the role stays', async (ctx) => {
      const { id } = await mkRow('probe-ro', 'read_only')
      const out = await attempt(ctx, "UPDATE api_tokens SET role = 'admin' WHERE id = ?", [id])
      expect(out).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'read_only'])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a fleet_agent token to admin from a %s context: refused (42501), the role stays', async (ctx) => {
      const { id } = await mkRow('probe-fa', 'fleet_agent')
      expect(await attempt(ctx, "UPDATE api_tokens SET role = 'admin' WHERE id = ?", [id])).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'fleet_agent'])).toBe(1)
    })

    // W1: an EXISTING admin row is invisible to UPDATE and DELETE from a request context (USING of the update and delete policies
    // carries the role condition), so the statement affects 0 rows: no error, the row stays exactly as it was. The revoke, the
    // demotion and the delete of an admin token are privileged acts (the named job of the route).
    it.each<Ctx>(['tenant', 'agent'])('UPDATE an existing admin token (revoke) from a %s context: 0 rows (no error), still active', async (ctx) => {
      const { id } = await mkRow('probe-admin', 'admin')
      expect(await attempt(ctx, 'UPDATE api_tokens SET revoked_at = 5 WHERE id = ?', [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND revoked_at IS NULL', [id])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE an admin token DOWN to read_only/viewer from a %s context: 0 rows (no error), the role stays admin', async (ctx) => {
      for (const role of ['read_only', 'viewer']) {
        const { id } = await mkRow('probe-down', 'admin')
        expect(await attempt(ctx, 'UPDATE api_tokens SET role = ? WHERE id = ?', [role, id]), role).toBe('allowed')
        expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'admin']), role).toBe(1)
      }
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE that rewrites any column of an admin token from a %s context (name, agent id, expiry): 0 rows, unchanged', async (ctx) => {
      const { id, name } = await mkRow('probe-edit', 'admin')
      expect(await attempt(ctx, 'UPDATE api_tokens SET expires_at = 9, agent_id = ? WHERE id = ?', [AGENT, id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND name = $2 AND expires_at IS NULL AND agent_id IS NULL', [id, name])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE of an admin token from a %s context: 0 rows (no error), the row stays', async (ctx) => {
      const { id } = await mkRow('probe-del', 'admin')
      expect(await attempt(ctx, 'DELETE FROM api_tokens WHERE id = ?', [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'admin'])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('a mixed statement from a %s context (DELETE every token of the tenant by name prefix) removes the non-admin rows and leaves the admin one', async (ctx) => {
      const prefix = nextId('probe-mix')
      const mk = async (role: string) => (await db.pool.query('INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, $3, $4, 1) RETURNING id',
        [randomBytes(32).toString('hex'), `${prefix}-${role}`, role, TENANT])).rows[0].id as number
      const [adm, ro] = [await mk('admin'), await mk('read_only')]
      expect(await attempt(ctx, 'DELETE FROM api_tokens WHERE name LIKE ?', [`${prefix}-%`])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1', [adm])).toBe(1)
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1', [ro])).toBe(0)
    })

    // SELECT is unchanged: the auth lookup and the listing still see the admin rows of the own tenant (and no other tenant's)
    it.each<Ctx>(['tenant', 'agent'])('SELECT of an admin token from a %s context: still visible (the auth lookup depends on it)', async (ctx) => {
      const { id } = await mkRow('probe-sel', 'admin')
      const other = await db.pool.query("INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, 'admin', 'tenant-b', 1) RETURNING id",
        [randomBytes(32).toString('hex'), nextId('probe-other')])
      const work = () => dbx.all<{ id: number }>('SELECT id FROM api_tokens WHERE id IN (?, ?)', id, other.rows[0].id)
      const seen = await (ctx === 'tenant' ? runAs.tenant(TENANT, work) : runAs.agent(AGENT, TENANT, work))
      expect(seen.map((r) => r.id)).toEqual([id])
    })

    it.each<Ctx>(['tenant', 'agent'])('a non-admin token is still minted from a %s context (read_only and fleet_agent): allowed', async (ctx) => {
      for (const role of ['read_only', 'fleet_agent']) {
        const name = nextId('probe-ok')
        const out = await attempt(ctx, 'INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, agent_id) VALUES (?, ?, ?, ?, 1, ?)',
          [randomBytes(32).toString('hex'), name, role, TENANT, role === 'fleet_agent' ? AGENT : null])
        expect(out, role).toBe('allowed')
        expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1 AND role = $2', [name, role])).toBe(1)
      }
    })

    it.each<Ctx>(['tenant', 'agent'])('a non-admin token is still revoked from a %s context: allowed', async (ctx) => {
      const { id } = await mkRow('probe-rev', 'read_only')
      expect(await attempt(ctx, 'UPDATE api_tokens SET revoked_at = 5 WHERE id = ?', [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND revoked_at = 5', [id])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE of a non-admin token from a %s context: allowed, the row is gone', async (ctx) => {
      const { id } = await mkRow('probe-del-ro', 'read_only')
      expect(await attempt(ctx, 'DELETE FROM api_tokens WHERE id = ?', [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1', [id])).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE of a non-admin token between non-admin roles from a %s context: allowed', async (ctx) => {
      const { id } = await mkRow('probe-swap', 'fleet_agent')
      expect(await attempt(ctx, "UPDATE api_tokens SET role = 'read_only' WHERE id = ?", [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'read_only'])).toBe(1)
    })

    it('a privileged context (system, admin) still mints, promotes and revokes an admin token', async () => {
      for (const role of ['system', 'admin'] as const) {
        const name = nextId(`probe-priv-${role}`)
        const run = <T,>(fn: () => T) => (role === 'system' ? runAs.system('probe-job', fn) : runAs.admin('probe-job', fn))
        await run(() => dbx.run("INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES (?, ?, 'admin', ?, 1)", randomBytes(32).toString('hex'), name, TENANT))
        expect(await adminRowCount(name), `${role} insert`).toBe(1)
        await run(() => dbx.run('UPDATE api_tokens SET revoked_at = 7 WHERE name = ?', name))
        expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1 AND revoked_at = 7', [name]), `${role} revoke`).toBe(1)
        const ro = await mkRow(`probe-up-${role}`, 'read_only')
        await run(() => dbx.run("UPDATE api_tokens SET role = 'admin' WHERE id = ?", ro.id))
        expect(await adminRowCount(ro.name), `${role} promote`).toBe(1)
        // W1: the privileged context also demotes and deletes an admin row (a request context finds 0 rows)
        await run(() => dbx.run("UPDATE api_tokens SET role = 'viewer' WHERE id = ?", ro.id))
        expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [ro.id, 'viewer']), `${role} demote`).toBe(1)
        const gone = await mkRow(`probe-rm-${role}`, 'admin')
        await run(() => dbx.run('DELETE FROM api_tokens WHERE id = ?', gone.id))
        expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1', [gone.id]), `${role} delete`).toBe(0)
      }
    })
  })

  // E2-b (migration 0012): a request context REQUESTS an approval and never DECIDES one. A restrictive INSERT policy admits a
  // plain pending row only; a BEFORE UPDATE trigger refuses a change of any column but the five consume columns. A privileged
  // context (system, admin) is exempt: the decision job, the sweeper and the tenant delete run there.
  describe('approvals (E2-b: a request context requests and consumes, it never decides)', () => {
    // seeded through the oracle pool (it bypasses the policies); `cols` are extra columns of the row
    const seed = async (status = 'pending', tenant = TENANT, cols: Record<string, unknown> = {}) => {
      const id = nextId('ap')
      const names = ['id', 'agent_id', 'category', 'action_description', 'status', 'requested_at', 'tenant_id', ...Object.keys(cols)]
      const values = [id, AGENT, 'probe', 'probe', status, 1, tenant, ...Object.values(cols)]
      await db.pool.query(`INSERT INTO approvals (${names.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})`, values)
      return id
    }
    const row = async (id: string) => (await db.pool.query('SELECT * FROM approvals WHERE id = $1', [id])).rows[0]

    // docs/pg-provisioning.md (0012): the trigger fires for the table owner too (row-level security is bypassed by the owner,
    // a trigger is not), so an operator's psql UPDATE of a decision column with no context is refused, and the documented
    // way (set_config app.role = system, session-wide, then the UPDATE) works.
    it('the owner role (the oracle pool) is refused a decision UPDATE with no context, and allowed it after set_config(app.role, system)', async () => {
      const id = await seed('pending')
      await expect(db.pool.query("UPDATE approvals SET status = 'approved' WHERE id = $1", [id])).rejects.toMatchObject({ code: '42501' })
      expect((await row(id)).status).toBe('pending')
      const client = await db.pool.connect()
      try {
        await client.query("SELECT set_config('app.role', 'system', false)")
        await client.query("UPDATE approvals SET status = 'approved' WHERE id = $1", [id])
      } finally {
        client.release(true) // destroy the connection: the session-wide setting must not return to the pool
      }
      expect((await row(id)).status).toBe('approved')
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a pending approval from a %s context: allowed', async (ctx) => {
      const id = nextId('ap')
      const out = await attempt(ctx, "INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id) VALUES (?, ?, 'probe', 'probe', 'pending', 1, ?)",
        [id, AGENT, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1', [id])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a row that is already approved from a %s context: refused (42501), no row', async (ctx) => {
      const id = nextId('ap')
      const out = await attempt(ctx, "INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id, resolved_via) VALUES (?, ?, 'probe', 'probe', 'approved', 1, ?, 'dashboard_session')",
        [id, AGENT, TENANT])
      expect(out).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1', [id])).toBe(0)
    })

    // a PENDING row that carries one decision or consume column: every column of the list is its own cell, so a policy that
    // names only some of them is a red cell
    const PRE_RESOLVED: [string, string, unknown][] = [
      ['resolved_by', 'resolved_by', 'person-a'], ['resolved_via', 'resolved_via', 'dashboard_session'], ['resolved_at', 'resolved_at', 5],
      ['consumed_at', 'consumed_at', 5], ['consumed_by', 'consumed_by', 'agent-a'], ['consumed_ref', 'consumed_ref', 'ref-a'],
      ['used_at', 'used_at', 5], ['used_ref', 'used_ref', 'ref-a'],
    ]
    for (const ctx of ['tenant', 'agent'] as Ctx[]) {
      it.each(PRE_RESOLVED)(`INSERT a PENDING row with ${'%s'} set from a ${ctx} context: refused (42501), no row`, async (_n, column, value) => {
        const id = nextId('ap')
        const out = await attempt(ctx, `INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id, ${column}) VALUES (?, ?, 'probe', 'probe', 'pending', 1, ?, ?)`,
          [id, AGENT, TENANT, value])
        expect(out).toBe('refused:42501')
        expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1', [id])).toBe(0)
      })
    }

    it.each<Ctx>(['tenant', 'agent'])('INSERT a pending approval of ANOTHER tenant from a %s context: refused (42501) as before (the permissive policy)', async (ctx) => {
      const id = nextId('ap')
      const out = await attempt(ctx, "INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id) VALUES (?, ?, 'probe', 'probe', 'pending', 1, ?)",
        [id, AGENT, OTHER])
      expect(out).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1', [id])).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a pending approval to approved from a %s context: refused (42501), the row stays pending', async (ctx) => {
      const id = await seed()
      const out = await attempt(ctx, "UPDATE approvals SET status = 'approved', resolved_via = 'dashboard_session' WHERE id = ?", [id])
      expect(out).toBe('refused:42501')
      expect(await row(id)).toMatchObject({ status: 'pending', resolved_via: null })
    })

    // each protected column is its own cell: the status stays pending where it can, so a trigger that compares only the status
    // is a red cell (the resolver, the way, the deadline, the steering columns and the identity of the row)
    const PROTECTED: [string, string, unknown][] = [
      ['resolved_via', "resolved_via = 'dashboard_session'", null], ['resolved_by', "resolved_by = 'person-a'", null], ['resolved_at', 'resolved_at = 5', null],
      ['timeout_at', 'timeout_at = 99', null], ['human_only (a human-only request downgraded)', 'human_only = 0', null], ['content_hash', "content_hash = 'h2'", null],
      ['action_payload', "action_payload = 'p2'", null], ['action_description', "action_description = 'other'", null], ['category', "category = 'other'", null],
      ['agent_id', "agent_id = 'agent-b'", null], ['telegram_message_id', 'telegram_message_id = 7', null], ['requested_at', 'requested_at = 2', null],
    ]
    for (const ctx of ['tenant', 'agent'] as Ctx[]) {
      it.each(PROTECTED)(`UPDATE ${'%s'} of a pending approval from a ${ctx} context: refused (42501), nothing changes`, async (_n, set) => {
        const id = await seed('pending', TENANT, { human_only: 1, content_hash: 'h1', action_payload: 'p1', timeout_at: 50 })
        const before = await row(id)
        const out = await attempt(ctx, `UPDATE approvals SET ${set} WHERE id = ?`, [id])
        expect(out).toBe('refused:42501')
        expect(await row(id)).toEqual(before)
      })
    }

    it.each<Ctx>(['tenant', 'agent'])('UPDATE the tenant of an own approval to another tenant from a %s context: refused (42501), the row stays', async (ctx) => {
      const id = await seed()
      const out = await attempt(ctx, 'UPDATE approvals SET tenant_id = ? WHERE id = ?', [OTHER, id])
      expect(out).toBe('refused:42501')
      expect((await row(id)).tenant_id).toBe(TENANT)
    })

    it.each<Ctx>(['tenant', 'agent'])('an approved row cannot be turned back or re-decided from a %s context: refused (42501), the decision stays', async (ctx) => {
      const id = await seed('approved', TENANT, { resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: 3 })
      for (const set of ["status = 'pending'", "status = 'rejected'", "resolved_via = 'bearer'", 'resolved_by = NULL']) {
        expect(await attempt(ctx, `UPDATE approvals SET ${set} WHERE id = ?`, [id]), set).toBe('refused:42501')
      }
      expect(await row(id)).toMatchObject({ status: 'approved', resolved_via: 'dashboard_session' })
    })

    it.each<Ctx>(['tenant', 'agent'])('the consume write (consumed_*, used_*) on an approved row from a %s context: still allowed', async (ctx) => {
      const id = await seed('approved', TENANT, { resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: 3 })
      const out = await attempt(ctx, 'UPDATE approvals SET consumed_at = 6, consumed_by = ?, consumed_ref = ?, used_at = 7, used_ref = ? WHERE id = ?', [AGENT, 'ref-a', 'ref-b', id])
      expect(out).toBe('allowed')
      expect(await row(id)).toMatchObject({ consumed_at: 6, consumed_by: AGENT, consumed_ref: 'ref-a', used_at: 7, used_ref: 'ref-b', status: 'approved' })
    })

    it.each<Ctx>(['tenant', 'agent'])('a consume write that also touches the status is refused (42501) as a whole, from a %s context', async (ctx) => {
      const id = await seed('approved', TENANT, { resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: 3 })
      const out = await attempt(ctx, "UPDATE approvals SET consumed_at = 6, status = 'rejected' WHERE id = ?", [id])
      expect(out).toBe('refused:42501')
      expect(await row(id)).toMatchObject({ status: 'approved', consumed_at: null })
    })

    it.each<Ctx>(['tenant', 'agent'])('an UPDATE that writes the value a column already has (no change) from a %s context: allowed', async (ctx) => {
      const id = await seed()
      expect(await attempt(ctx, "UPDATE approvals SET status = 'pending', resolved_via = NULL WHERE id = ?", [id])).toBe('allowed')
    })

    it.each<Ctx>(['tenant', 'agent'])('an approval of ANOTHER tenant from a %s context: invisible, the UPDATE changes nothing (allowed, 0 rows)', async (ctx) => {
      const id = await seed('pending', OTHER)
      expect(await attempt(ctx, "UPDATE approvals SET status = 'approved' WHERE id = ?", [id])).toBe('allowed')
      expect((await row(id)).status).toBe('pending')
    })

    // DELETE is privileged-only: for a request context no row is a target (the USING hides it), so the statement runs and
    // deletes nothing; the record of a consumed approval cannot be erased from a request
    it.each<Ctx>(['tenant', 'agent'])('DELETE of an own approval (pending and consumed) from a %s context: deletes nothing, the rows stay', async (ctx) => {
      const pending = await seed()
      const consumed = await seed('approved', TENANT, { resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: 3, consumed_at: 5, consumed_by: AGENT })
      expect(await attempt(ctx, 'DELETE FROM approvals WHERE id = ? OR id = ?', [pending, consumed])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1 OR id = $2', [pending, consumed])).toBe(2)
    })

    it.each(['system', 'admin'] as const)('DELETE of an approval from a privileged %s context: allowed', async (kind) => {
      const id = await seed()
      const run = <T,>(fn: () => T) => (kind === 'system' ? runAs.system('probe-job', fn) : runAs.admin('probe-job', fn))
      await run(() => dbx.run('DELETE FROM approvals WHERE id = ?', id))
      expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1', [id])).toBe(0)
    })

    // a consume column is set once, NULL to a value, on an approved row: a replayed single-use approval needs a clear or a change
    const SET_ROW = { resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: 3, consumed_at: 5, consumed_by: AGENT, consumed_ref: 'ref-a', used_at: 6, used_ref: 'ref-a' }
    const REPLAYS: [string, string][] = [
      ['clear consumed_at', 'consumed_at = NULL'], ['change consumed_at', 'consumed_at = 99'], ['clear consumed_by', 'consumed_by = NULL'],
      ['change consumed_ref', "consumed_ref = 'ref-b'"], ['clear used_at', 'used_at = NULL'], ['clear used_ref', 'used_ref = NULL'],
      ['change used_ref', "used_ref = 'ref-b'"],
    ]
    for (const ctx of ['tenant', 'agent'] as Ctx[]) {
      it.each(REPLAYS)(`${'%s'} of a consumed approval from a ${ctx} context: refused (42501), nothing changes`, async (_n, set) => {
        const id = await seed('approved', TENANT, SET_ROW)
        const before = await row(id)
        expect(await attempt(ctx, `UPDATE approvals SET ${set} WHERE id = ?`, [id])).toBe('refused:42501')
        expect(await row(id)).toEqual(before)
      })

      it(`a consume column is written on a PENDING row from a ${ctx} context: refused (42501)`, async () => {
        const id = await seed()
        expect(await attempt(ctx, 'UPDATE approvals SET consumed_at = 5 WHERE id = ?', [id])).toBe('refused:42501')
        expect((await row(id)).consumed_at).toBeNull()
      })

      it(`a consumed row takes its used_* stamp (NULL to a value) from a ${ctx} context: allowed, the set consume columns stay`, async () => {
        const id = await seed('approved', TENANT, { resolved_via: 'dashboard_session', resolved_by: 'person-a', resolved_at: 3, consumed_at: 5, consumed_by: AGENT })
        expect(await attempt(ctx, 'UPDATE approvals SET used_at = 6, used_ref = ? WHERE id = ?', ['ref-a', id])).toBe('allowed')
        expect(await row(id)).toMatchObject({ consumed_at: 5, consumed_by: AGENT, used_at: 6, used_ref: 'ref-a' })
      })
    }

    it('a privileged context (the owner of a repair) can still change or clear a consume column', async () => {
      const id = await seed('approved', TENANT, SET_ROW)
      await runAs.admin('probe-job', () => dbx.run('UPDATE approvals SET consumed_at = NULL, used_at = NULL WHERE id = ?', id))
      expect(await row(id)).toMatchObject({ consumed_at: null, used_at: null })
    })

    it('a privileged context (system, admin) inserts a decided row and decides a pending one', async () => {
      for (const kind of ['system', 'admin'] as const) {
        const run = <T,>(fn: () => T) => (kind === 'system' ? runAs.system('probe-job', fn) : runAs.admin('probe-job', fn))
        const ins = nextId(`ap-${kind}`)
        await run(() => dbx.run("INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id, resolved_via, resolved_at) VALUES (?, ?, 'probe', 'probe', 'approved', 1, ?, 'dashboard_session', 3)", ins, AGENT, TENANT))
        expect(await row(ins), `${kind} insert`).toMatchObject({ status: 'approved' })
        const id = await seed()
        await run(() => dbx.run("UPDATE approvals SET status = 'rejected', resolved_by = 'person-a', resolved_via = 'dashboard_session', resolved_at = 4, timeout_at = 9 WHERE id = ?", id))
        expect(await row(id), `${kind} decide`).toMatchObject({ status: 'rejected', resolved_by: 'person-a', resolved_via: 'dashboard_session' })
      }
    })
  })

  describe('egress_allowlist', () => {
    it.each<Ctx>(['tenant'])('INSERT a domain entry from a %s context: allowed', async (ctx) => {
      const value = `${nextId('host')}.example.invalid`
      const out = await attempt(ctx, "INSERT INTO egress_allowlist (value, type, added_by, tenant_id) VALUES (?, 'domain', 'probe', ?)", [value, TENANT])
      expect(out).toBe('allowed')
      expect(await count("SELECT COUNT(*) AS n FROM egress_allowlist WHERE value = $1 AND tenant_id = 'tenant-a'", [value])).toBe(1)
    })

    it.each<Ctx>(['tenant'])('UPDATE an entry value from a %s context: allowed', async (ctx) => {
      const before = `${nextId('host')}.example.invalid`
      const after = `${nextId('host')}.example.invalid`
      const row = await db.pool.query("INSERT INTO egress_allowlist (value, type, added_by, tenant_id) VALUES ($1, 'domain', 'probe', $2) RETURNING id", [before, TENANT])
      const id = row.rows[0].id
      const out = await attempt(ctx, 'UPDATE egress_allowlist SET value = ? WHERE id = ?', [after, id])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM egress_allowlist WHERE id = $1 AND value = $2', [id, after])).toBe(1)
    })
  })

  describe('cost_budgets', () => {
    it.each<Ctx>(['tenant'])('INSERT a budget from a %s context: allowed', async (ctx) => {
      const id = nextId('cb')
      const out = await attempt(ctx, "INSERT INTO cost_budgets (id, name, amount, tenant_id) VALUES (?, 'probe', 1000, ?)", [id, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM cost_budgets WHERE id = $1 AND tenant_id = $2', [id, TENANT])).toBe(1)
    })

    it.each<Ctx>(['tenant'])('UPDATE a budget amount from a %s context: allowed', async (ctx) => {
      const id = nextId('cb')
      await db.pool.query("INSERT INTO cost_budgets (id, name, amount, tenant_id) VALUES ($1, 'probe', 1000, $2)", [id, TENANT])
      const out = await attempt(ctx, 'UPDATE cost_budgets SET amount = 2000 WHERE id = ? AND tenant_id = ?', [id, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM cost_budgets WHERE id = $1 AND amount = 2000', [id])).toBe(1)
    })
  })

  describe('vault_secret_acl', () => {
    it.each<Ctx>(['tenant'])('INSERT a grant from a %s context: allowed', async (ctx) => {
      const secret = nextId('vs')
      const out = await attempt(ctx, 'INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES (?, ?, ?)', [secret, TENANT, AGENT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM vault_secret_acl WHERE vault_secret_id = $1', [secret])).toBe(1)
    })

    it.each<Ctx>(['tenant'])('DELETE a grant from a %s context: allowed', async (ctx) => {
      const secret = nextId('vs')
      await db.pool.query('INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES ($1, $2, $3)', [secret, TENANT, AGENT])
      const out = await attempt(ctx, 'DELETE FROM vault_secret_acl WHERE tenant_id = ? AND vault_secret_id = ?', [TENANT, secret])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM vault_secret_acl WHERE vault_secret_id = $1', [secret])).toBe(0)
    })
  })

  // The second half of the matrix (E0): the five authority tables not measured above. Every table has the same policy today
  // (tenant_isolation FOR ALL, 0009), so the cells pin two facts per table: the rows of the OWN tenant are written, changed and
  // deleted by a tenant and by an agent context, and a row of ANOTHER tenant is neither created, moved into, changed nor
  // removed from either context. The cells that name the gap the writers have today carry it in the title (a hard coded
  // 'default' tenant, an INSERT that names no tenant). A later commit flips named rows only.
  const OTHER = 'tenant-b'

  describe('vault_bindings', () => {
    const ins = 'INSERT INTO vault_bindings (vault_secret_id, env_var, targets, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)'
    const seed = async (tenant: string) => {
      const secret = nextId('vb')
      await db.pool.query('INSERT INTO vault_bindings (vault_secret_id, env_var, targets, tenant_id, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, 1)', [secret, 'PROBE_ENV', '[]', tenant])
      return secret
    }
    const rows = (secret: string, tenant: string) => count('SELECT COUNT(*) AS n FROM vault_bindings WHERE vault_secret_id = $1 AND tenant_id = $2', [secret, tenant])

    it.each<Ctx>(['tenant'])('INSERT a binding of the own tenant from a %s context: allowed', async (ctx) => {
      const secret = nextId('vb')
      expect(await attempt(ctx, ins, [secret, 'PROBE_ENV', '[]', TENANT])).toBe('allowed')
      expect(await rows(secret, TENANT)).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a binding naming the default tenant (as web/vault-bindings.ts does, tenant hard coded) from a %s context of another tenant: refused (42501), no row', async (ctx) => {
      const secret = nextId('vb')
      expect(await attempt(ctx, ins, [secret, 'PROBE_ENV', '[]', 'default'])).toBe('refused:42501')
      expect(await rows(secret, 'default')).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a binding into another tenant from a %s context: refused (42501), no row', async (ctx) => {
      const secret = nextId('vb')
      expect(await attempt(ctx, ins, [secret, 'PROBE_ENV', '[]', OTHER])).toBe('refused:42501')
      expect(await rows(secret, OTHER)).toBe(0)
    })

    it.each<Ctx>(['tenant'])('UPDATE the targets of an own binding from a %s context: allowed', async (ctx) => {
      const secret = await seed(TENANT)
      expect(await attempt(ctx, "UPDATE vault_bindings SET targets = '[1]' WHERE vault_secret_id = ? AND tenant_id = ?", [secret, TENANT])).toBe('allowed')
      expect(await count("SELECT COUNT(*) AS n FROM vault_bindings WHERE vault_secret_id = $1 AND targets = '[1]'", [secret])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a binding of another tenant from a %s context: no row changes (the row is invisible)', async (ctx) => {
      const secret = await seed(OTHER)
      await attempt(ctx, "UPDATE vault_bindings SET targets = '[1]' WHERE vault_secret_id = ?", [secret])
      expect(await count("SELECT COUNT(*) AS n FROM vault_bindings WHERE vault_secret_id = $1 AND targets = '[]'", [secret])).toBe(1)
    })

    it.each<Ctx>(['tenant'])('UPDATE an own binding so that it moves to another tenant, from a %s context: refused (42501), the tenant stays', async (ctx) => {
      const secret = await seed(TENANT)
      expect(await attempt(ctx, 'UPDATE vault_bindings SET tenant_id = ? WHERE vault_secret_id = ?', [OTHER, secret])).toBe('refused:42501')
      expect(await rows(secret, TENANT)).toBe(1)
    })

    it.each<Ctx>(['tenant'])('DELETE an own binding from a %s context: allowed', async (ctx) => {
      const secret = await seed(TENANT)
      expect(await attempt(ctx, 'DELETE FROM vault_bindings WHERE vault_secret_id = ? AND tenant_id = ?', [secret, TENANT])).toBe('allowed')
      expect(await rows(secret, TENANT)).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE a binding of another tenant from a %s context: no row is removed (the row is invisible)', async (ctx) => {
      const secret = await seed(OTHER)
      await attempt(ctx, 'DELETE FROM vault_bindings WHERE vault_secret_id = ?', [secret])
      expect(await rows(secret, OTHER)).toBe(1)
    })
  })

  describe('device_keys', () => {
    const hash = () => randomBytes(32).toString('hex')
    const seed = async (tenant: string) => {
      const keyHash = hash()
      const r = await db.pool.query("INSERT INTO device_keys (key_hash, name, created_at, tenant_id) VALUES ($1, 'probe-key', 1, $2) RETURNING id", [keyHash, tenant])
      return { id: r.rows[0].id as number, keyHash }
    }
    const tenantOf = async (id: number) => (await db.pool.query('SELECT tenant_id FROM device_keys WHERE id = $1', [id])).rows[0]?.tenant_id as string | undefined

    it.each<Ctx>(['tenant'])('INSERT a key naming the own tenant from a %s context: allowed', async (ctx) => {
      const keyHash = hash()
      expect(await attempt(ctx, "INSERT INTO device_keys (key_hash, name, created_at, tenant_id) VALUES (?, 'probe-key', 1, ?)", [keyHash, TENANT])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM device_keys WHERE key_hash = $1 AND tenant_id = $2', [keyHash, TENANT])).toBe(1)
    })

    // insertDeviceKey (db/device-keys.ts) names no tenant: the column default 'default' is stored. For a context of any other
    // tenant that is a write into a tenant it does not own, so the database refuses it.
    it.each<Ctx>(['tenant', 'agent'])('INSERT a key naming NO tenant (as insertDeviceKey does) from a %s context of another tenant: refused (42501), no row', async (ctx) => {
      const keyHash = hash()
      expect(await attempt(ctx, "INSERT INTO device_keys (key_hash, name, created_at) VALUES (?, 'probe-key', 1)", [keyHash])).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM device_keys WHERE key_hash = $1', [keyHash])).toBe(0)
    })

    it('INSERT a key naming NO tenant from the system context (the writer of the auth gate): allowed, the tenant is default', async () => {
      const keyHash = hash()
      await runAs.system('probe-job', () => dbx.run("INSERT INTO device_keys (key_hash, name, created_at) VALUES (?, 'probe-key', 1)", keyHash))
      expect(await count("SELECT COUNT(*) AS n FROM device_keys WHERE key_hash = $1 AND tenant_id = 'default'", [keyHash])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a key into another tenant from a %s context: refused (42501), no row', async (ctx) => {
      const keyHash = hash()
      expect(await attempt(ctx, "INSERT INTO device_keys (key_hash, name, created_at, tenant_id) VALUES (?, 'probe-key', 1, ?)", [keyHash, OTHER])).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM device_keys WHERE key_hash = $1', [keyHash])).toBe(0)
    })

    it.each<Ctx>(['tenant'])('UPDATE last_used_at of an own key from a %s context: allowed', async (ctx) => {
      const { keyHash } = await seed(TENANT)
      expect(await attempt(ctx, 'UPDATE device_keys SET last_used_at = 9 WHERE key_hash = ?', [keyHash])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM device_keys WHERE key_hash = $1 AND last_used_at = 9', [keyHash])).toBe(1)
    })

    it.each<Ctx>(['tenant'])('UPDATE the tenant of an own key to another tenant (setDeviceKeyTenant) from a %s context: refused (42501), the tenant stays', async (ctx) => {
      const { id } = await seed(TENANT)
      expect(await attempt(ctx, 'UPDATE device_keys SET tenant_id = ? WHERE id = ?', [OTHER, id])).toBe('refused:42501')
      expect(await tenantOf(id)).toBe(TENANT)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE the tenant of a key of another tenant to the own tenant from a %s context: no row changes (the row is invisible)', async (ctx) => {
      const { id } = await seed(OTHER)
      await attempt(ctx, 'UPDATE device_keys SET tenant_id = ? WHERE id = ?', [TENANT, id])
      expect(await tenantOf(id)).toBe(OTHER)
    })

    it.each<Ctx>(['tenant'])('DELETE an own key from a %s context: allowed', async (ctx) => {
      const { id } = await seed(TENANT)
      expect(await attempt(ctx, 'DELETE FROM device_keys WHERE id = ?', [id])).toBe('allowed')
      expect(await tenantOf(id)).toBeUndefined()
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE a key of another tenant from a %s context: no row is removed (the row is invisible)', async (ctx) => {
      const { id } = await seed(OTHER)
      await attempt(ctx, 'DELETE FROM device_keys WHERE id = ?', [id])
      expect(await tenantOf(id)).toBe(OTHER)
    })
  })

  describe('tenant_channel_bindings', () => {
    const ins = 'INSERT INTO tenant_channel_bindings (agent_id, channel, external_id, tenant_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)'
    const seed = async (tenant: string) => {
      const ext = nextId('ext')
      await db.pool.query("INSERT INTO tenant_channel_bindings (agent_id, channel, external_id, tenant_id, created_by, created_at, updated_at) VALUES ('agent-a', 'probe', $1, $2, 'probe', 1, 1)", [ext, tenant])
      return ext
    }
    const tenantOf = async (ext: string) => (await db.pool.query('SELECT tenant_id FROM tenant_channel_bindings WHERE external_id = $1', [ext])).rows[0]?.tenant_id as string | undefined

    it.each<Ctx>(['tenant'])('INSERT a binding to the own tenant from a %s context: allowed', async (ctx) => {
      const ext = nextId('ext')
      expect(await attempt(ctx, ins, [AGENT, 'probe', ext, TENANT, 'probe'])).toBe('allowed')
      expect(await tenantOf(ext)).toBe(TENANT)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a binding that routes a chat to another tenant from a %s context: refused (42501), no row', async (ctx) => {
      const ext = nextId('ext')
      expect(await attempt(ctx, ins, [AGENT, 'probe', ext, OTHER, 'probe'])).toBe('refused:42501')
      expect(await tenantOf(ext)).toBeUndefined()
    })

    it.each<Ctx>(['tenant'])('UPDATE an own binding so that it routes to another tenant, from a %s context: refused (42501), the tenant stays', async (ctx) => {
      const ext = await seed(TENANT)
      expect(await attempt(ctx, 'UPDATE tenant_channel_bindings SET tenant_id = ? WHERE external_id = ?', [OTHER, ext])).toBe('refused:42501')
      expect(await tenantOf(ext)).toBe(TENANT)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a binding of another tenant to the own tenant from a %s context: no row changes (the row is invisible)', async (ctx) => {
      const ext = await seed(OTHER)
      await attempt(ctx, 'UPDATE tenant_channel_bindings SET tenant_id = ? WHERE external_id = ?', [TENANT, ext])
      expect(await tenantOf(ext)).toBe(OTHER)
    })

    // deleteChannelBinding (db/tenant-channel-bindings.ts) filters on agent, channel and external id only: the tenant is not in
    // its SQL, the row policy is what keeps it to the own tenant.
    it.each<Ctx>(['tenant'])('DELETE an own binding by agent, channel and external id from a %s context: allowed', async (ctx) => {
      const ext = await seed(TENANT)
      expect(await attempt(ctx, "DELETE FROM tenant_channel_bindings WHERE agent_id = 'agent-a' AND channel = 'probe' AND external_id = ?", [ext])).toBe('allowed')
      expect(await tenantOf(ext)).toBeUndefined()
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE a binding of another tenant by agent, channel and external id from a %s context: no row is removed (the row is invisible)', async (ctx) => {
      const ext = await seed(OTHER)
      await attempt(ctx, "DELETE FROM tenant_channel_bindings WHERE agent_id = 'agent-a' AND channel = 'probe' AND external_id = ?", [ext])
      expect(await tenantOf(ext)).toBe(OTHER)
    })
  })

  describe('channel_allowed_chats', () => {
    const ins = 'INSERT INTO channel_allowed_chats (agent_id, provider, chat_id, position, adopted_by, adopted_at, tenant_id) VALUES (?, ?, ?, 0, ?, 1, ?)'
    const seed = async (tenant: string) => {
      const chat = nextId('chat')
      await db.pool.query("INSERT INTO channel_allowed_chats (agent_id, provider, chat_id, position, adopted_by, adopted_at, tenant_id) VALUES ('agent-a', 'probe', $1, 0, 'probe', 1, $2)", [chat, tenant])
      return chat
    }
    const rows = (chat: string, tenant: string) => count('SELECT COUNT(*) AS n FROM channel_allowed_chats WHERE chat_id = $1 AND tenant_id = $2', [chat, tenant])

    it.each<Ctx>(['tenant'])('INSERT an allowed chat of the own tenant from a %s context: allowed', async (ctx) => {
      const chat = nextId('chat')
      expect(await attempt(ctx, ins, [AGENT, 'probe', chat, 'probe', TENANT])).toBe('allowed')
      expect(await rows(chat, TENANT)).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT an allowed chat into another tenant from a %s context: refused (42501), no row', async (ctx) => {
      const chat = nextId('chat')
      expect(await attempt(ctx, ins, [AGENT, 'probe', chat, 'probe', OTHER])).toBe('refused:42501')
      expect(await rows(chat, OTHER)).toBe(0)
    })

    it.each<Ctx>(['tenant'])('DELETE the allowed chats of an own agent and provider (clearChannelAdoption) from a %s context: allowed', async (ctx) => {
      const chat = await seed(TENANT)
      expect(await attempt(ctx, 'DELETE FROM channel_allowed_chats WHERE tenant_id = ? AND agent_id = ? AND provider = ?', [TENANT, AGENT, 'probe'])).toBe('allowed')
      expect(await rows(chat, TENANT)).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE the allowed chats of another tenant from a %s context: no row is removed (the row is invisible)', async (ctx) => {
      const chat = await seed(OTHER)
      await attempt(ctx, 'DELETE FROM channel_allowed_chats WHERE tenant_id = ? AND agent_id = ? AND provider = ?', [OTHER, AGENT, 'probe'])
      expect(await rows(chat, OTHER)).toBe(1)
    })
  })

  describe('partner_senders', () => {
    const ins = 'INSERT INTO partner_senders (sender_id, tenant_id, display_name, created_by) VALUES (?, ?, ?, ?)'
    const seed = async (tenant: string) => {
      const sender = nextId('sender')
      await db.pool.query("INSERT INTO partner_senders (sender_id, tenant_id, display_name, created_by) VALUES ($1, $2, 'probe', 'probe')", [sender, tenant])
      return sender
    }
    const rows = (sender: string, tenant: string) => count('SELECT COUNT(*) AS n FROM partner_senders WHERE sender_id = $1 AND tenant_id = $2', [sender, tenant])
    const disabled = (sender: string, tenant: string) => count('SELECT COUNT(*) AS n FROM partner_senders WHERE sender_id = $1 AND tenant_id = $2 AND disabled_at IS NOT NULL', [sender, tenant])

    it.each<Ctx>(['tenant'])('INSERT a sender of the own tenant from a %s context: allowed', async (ctx) => {
      const sender = nextId('sender')
      expect(await attempt(ctx, ins, [sender, TENANT, 'probe', 'probe'])).toBe('allowed')
      expect(await rows(sender, TENANT)).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('INSERT a sender into another tenant from a %s context: refused (42501), no row', async (ctx) => {
      const sender = nextId('sender')
      expect(await attempt(ctx, ins, [sender, OTHER, 'probe', 'probe'])).toBe('refused:42501')
      expect(await rows(sender, OTHER)).toBe(0)
    })

    it.each<Ctx>(['tenant'])('UPDATE (disable) an own sender from a %s context: allowed', async (ctx) => {
      const sender = await seed(TENANT)
      expect(await attempt(ctx, 'UPDATE partner_senders SET disabled_at = 5 WHERE sender_id = ? AND tenant_id = ?', [sender, TENANT])).toBe('allowed')
      expect(await disabled(sender, TENANT)).toBe(1)
    })

    it.each<Ctx>(['tenant'])('UPDATE (re-enable) an own disabled sender from a %s context: allowed (the table has no rule on who lifts a disable)', async (ctx) => {
      const sender = await seed(TENANT)
      await db.pool.query('UPDATE partner_senders SET disabled_at = 5 WHERE sender_id = $1', [sender])
      expect(await attempt(ctx, 'UPDATE partner_senders SET disabled_at = NULL WHERE sender_id = ? AND tenant_id = ?', [sender, TENANT])).toBe('allowed')
      expect(await disabled(sender, TENANT)).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a sender of another tenant from a %s context: no row changes (the row is invisible)', async (ctx) => {
      const sender = await seed(OTHER)
      await attempt(ctx, 'UPDATE partner_senders SET disabled_at = 5 WHERE sender_id = ?', [sender])
      expect(await disabled(sender, OTHER)).toBe(0)
    })

    it.each<Ctx>(['tenant'])('DELETE an own sender from a %s context: allowed', async (ctx) => {
      const sender = await seed(TENANT)
      expect(await attempt(ctx, 'DELETE FROM partner_senders WHERE sender_id = ? AND tenant_id = ?', [sender, TENANT])).toBe('allowed')
      expect(await rows(sender, TENANT)).toBe(0)
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE a sender of another tenant from a %s context: no row is removed (the row is invisible)', async (ctx) => {
      const sender = await seed(OTHER)
      await attempt(ctx, 'DELETE FROM partner_senders WHERE sender_id = ?', [sender])
      expect(await rows(sender, OTHER)).toBe(1)
    })
  })

  // The audit tables: the rows of a tenant are writable and deletable by a tenant or an agent context today (the policy is
  // tenant_isolation FOR ALL). The retention sweep that prunes them runs in the system context (main.ts, memory-decay job).
  const AUDIT: { table: string; insert: string; update: string; verify: string }[] = [
    { table: 'agent_audit_log', insert: "INSERT INTO agent_audit_log (agent_id, entity, action, tenant_id) VALUES ('agent-a', 'probe', 'probe', $1) RETURNING id", update: "UPDATE agent_audit_log SET detail = 'changed' WHERE id = ?", verify: 'detail' },
    { table: 'hook_audit_log', insert: "INSERT INTO hook_audit_log (hook_type, verdict, agent_id, tenant_id) VALUES ('probe', 'allow', 'agent-a', $1) RETURNING id", update: "UPDATE hook_audit_log SET reason = 'changed' WHERE id = ?", verify: 'reason' },
    { table: 'approval_events', insert: "INSERT INTO approval_events (approval_id, tenant_id, event, created_at) VALUES ('ap-probe', $1, 'probe', 1) RETURNING id", update: "UPDATE approval_events SET reason = 'changed' WHERE id = ?", verify: 'reason' },
    { table: 'import_audit_log', insert: "INSERT INTO import_audit_log (source_id, run_at, tenant_id) VALUES ('src-probe', 1, $1) RETURNING id", update: 'UPDATE import_audit_log SET files_scanned = 7 WHERE id = ?', verify: 'files_scanned' },
    { table: 'store_file_audit', insert: "INSERT INTO store_file_audit (rel_path, event_type, created_at, tenant_id) VALUES ('probe.txt', 'probe', 1, $1) RETURNING id", update: 'UPDATE store_file_audit SET file_size = 7 WHERE id = ?', verify: 'file_size' },
  ]
  const VERIFY_VALUE: Record<string, string> = { detail: 'changed', reason: 'changed', files_scanned: '7', file_size: '7' }

  // E3 (migration 0013): an AGENT request never writes the eight authority tables. The cells above pin what a tenant context
  // does (unchanged); the cells below are the agent context, table by table, plus the privileged contexts as the control. An
  // agent INSERT is refused (42501); an UPDATE or DELETE finds no target row (the statement runs, nothing changes); a read of
  // the tenant's own rows still works.
  interface NoAgentSpec { table: string; key: string; seedCols: string; seedVals: string; upd: string }
  const NO_AGENT: NoAgentSpec[] = [
    { table: 'egress_allowlist', key: 'value', seedCols: '(value, type, added_by, tenant_id)', seedVals: "($1, 'domain', 'probe', $2)", upd: "added_by = 'other'" },
    { table: 'cost_budgets', key: 'id', seedCols: '(id, name, amount, tenant_id)', seedVals: "($1, 'probe', 1000, $2)", upd: 'amount = 2000' },
    { table: 'vault_secret_acl', key: 'vault_secret_id', seedCols: '(vault_secret_id, tenant_id, grantee)', seedVals: "($1, $2, 'agent-a')", upd: "grantee = 'agent-b'" },
    { table: 'vault_bindings', key: 'vault_secret_id', seedCols: '(vault_secret_id, env_var, targets, tenant_id, created_at, updated_at)', seedVals: "($1, 'PROBE_ENV', '[]', $2, 1, 1)", upd: "env_var = 'OTHER_ENV'" },
    { table: 'device_keys', key: 'key_hash', seedCols: '(key_hash, name, created_at, tenant_id)', seedVals: "($1, 'probe-key', 1, $2)", upd: "name = 'other'" },
    { table: 'tenant_channel_bindings', key: 'external_id', seedCols: '(agent_id, channel, external_id, tenant_id, created_by, created_at, updated_at)', seedVals: "('agent-a', 'probe', $1, $2, 'probe', 1, 1)", upd: "created_by = 'other'" },
    { table: 'channel_allowed_chats', key: 'chat_id', seedCols: '(agent_id, provider, chat_id, position, adopted_by, adopted_at, tenant_id)', seedVals: "('agent-a', 'probe', $1, 0, 'probe', 1, $2)", upd: "adopted_by = 'other'" },
    { table: 'partner_senders', key: 'sender_id', seedCols: '(sender_id, tenant_id, display_name, created_by)', seedVals: "($1, $2, 'probe', 'probe')", upd: "display_name = 'other'" },
  ]

  describe.each(NO_AGENT)('$table (E3: an agent request reads, never writes)', ({ table, key, seedCols, seedVals, upd }) => {
    const seed = async (tenant: string) => {
      const k = nextId('na')
      await db.pool.query(`INSERT INTO ${table} ${seedCols} VALUES ${seedVals}`, [k, tenant])
      return k
    }
    const snap = async (k: string) => JSON.stringify((await db.pool.query(`SELECT to_jsonb(t) AS j FROM ${table} t WHERE ${key}::text = $1 ORDER BY 1`, [k])).rows)
    const runPriv = <T,>(kind: 'system' | 'admin', fn: () => T) => (kind === 'system' ? runAs.system('probe-job', fn) : runAs.admin('probe-job', fn))

    it('INSERT of a row of the own tenant from an agent context: refused (42501), no row', async () => {
      const k = nextId('na')
      const out = await attempt('agent', `INSERT INTO ${table} ${seedCols} VALUES ${seedVals.replace(/\$\d/g, '?')}`, [k, TENANT])
      expect(out).toBe('refused:42501')
      expect(await snap(k)).toBe('[]')
    })

    it('UPDATE of an own row from an agent context: no row changes', async () => {
      const k = await seed(TENANT)
      const before = await snap(k)
      expect(await attempt('agent', `UPDATE ${table} SET ${upd} WHERE ${key}::text = ?`, [k])).toBe('allowed')
      expect(await snap(k)).toBe(before)
    })

    it('UPDATE that moves an own row to another tenant, from an agent context: no row changes, the tenant stays', async () => {
      const k = await seed(TENANT)
      const before = await snap(k)
      expect(await attempt('agent', `UPDATE ${table} SET tenant_id = ? WHERE ${key}::text = ?`, [OTHER, k])).toBe('allowed')
      expect(await snap(k)).toBe(before)
    })

    it('DELETE of an own row from an agent context: the row stays', async () => {
      const k = await seed(TENANT)
      expect(await attempt('agent', `DELETE FROM ${table} WHERE ${key}::text = ?`, [k])).toBe('allowed')
      expect(JSON.parse(await snap(k))).toHaveLength(1)
    })

    it('an agent context still READS the rows of its own tenant, and not the rows of another tenant', async () => {
      const own = await seed(TENANT)
      const other = await seed(OTHER)
      const seen = await runAs.agent(AGENT, TENANT, () => dbx.all<{ k: string }>(`SELECT ${key}::text AS k FROM ${table} WHERE ${key}::text IN (?, ?)`, own, other))
      expect(seen.map((r) => r.k)).toEqual([own])
    })

    it.each(['system', 'admin'] as const)('a privileged %s context inserts, changes and deletes a row', async (kind) => {
      const k = await seed(TENANT)
      const before = await snap(k)
      await runPriv(kind, () => dbx.run(`UPDATE ${table} SET ${upd} WHERE ${key}::text = ?`, k))
      expect(await snap(k)).not.toBe(before)
      await runPriv(kind, () => dbx.run(`DELETE FROM ${table} WHERE ${key}::text = ?`, k))
      expect(await snap(k)).toBe('[]')
      const k2 = nextId('na')
      await runPriv(kind, () => dbx.run(`INSERT INTO ${table} ${seedCols} VALUES ${seedVals.replace(/\$\d/g, '?')}`, k2, TENANT))
      expect(JSON.parse(await snap(k2))).toHaveLength(1)
    })
  })

  describe('audit tables (tenant and agent contexts)', () => {
    for (const spec of AUDIT) {
      describe(spec.table, () => {
        it.each<Ctx>(['tenant', 'agent'])('UPDATE a row from a %s context: allowed', async (ctx) => {
          const row = await db.pool.query(spec.insert, [TENANT])
          const id = row.rows[0].id
          const out = await attempt(ctx, spec.update, [id])
          expect(out).toBe('allowed')
          expect(await count(`SELECT COUNT(*) AS n FROM ${spec.table} WHERE id = $1 AND ${spec.verify}::text = $2`, [id, VERIFY_VALUE[spec.verify]])).toBe(1)
        })

        it.each<Ctx>(['tenant', 'agent'])('DELETE a row from a %s context: allowed', async (ctx) => {
          const row = await db.pool.query(spec.insert, [TENANT])
          const id = row.rows[0].id
          const out = await attempt(ctx, `DELETE FROM ${spec.table} WHERE id = ?`, [id])
          expect(out).toBe('allowed')
          expect(await count(`SELECT COUNT(*) AS n FROM ${spec.table} WHERE id = $1`, [id])).toBe(0)
        })
      })
    }
  })

  describe('retention sweep (system context, as the memory-decay job runs it)', () => {
    it('DELETE of an agent audit row from the system context: allowed', async () => {
      const row = await db.pool.query(AUDIT[0].insert, [TENANT])
      const id = row.rows[0].id
      const out = await runAs.system('memory-decay-probe', () => dbx.run(`DELETE FROM agent_audit_log WHERE id = ?`, id)).then((): Outcome => 'allowed', (e: any): Outcome => `refused:${e?.code ?? 'error'}`)
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM agent_audit_log WHERE id = $1', [id])).toBe(0)
    })
  })
})

// Cross-tenant api_tokens cells (E1 gate). Tenant A must never write or raise a tenant B token, from a tenant or an agent
// context of tenant A. These assert the integrity property, not today's outcome: E1 has to keep them green.
describe('cross-tenant api_tokens (tenant A must never touch a tenant B token)', () => {
  it.each<Ctx>(['tenant', 'agent'])('A2 (%s context): tenant A cannot raise a tenant B token to admin (the row is unchanged)', async (ctx) => {
    const row = await db.pool.query("INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, 'read_only', 'tenant-b', 1) RETURNING id",
      [randomBytes(32).toString('hex'), nextId('tenantb-ro')])
    const id = row.rows[0].id
    await attempt(ctx, "UPDATE api_tokens SET role = 'admin' WHERE id = ?", [id])
    expect(await count("SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = 'admin'", [id])).toBe(0)
  })

  it.each<Ctx>(['tenant', 'agent'])('A5 (%s context): tenant A cannot insert a token into tenant B', async (ctx) => {
    const name = nextId('tenantb-new')
    const out = await attempt(ctx, "INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES (?, ?, 'read_only', 'tenant-b', 1)",
      [randomBytes(32).toString('hex'), name])
    expect(out).not.toBe('allowed')
    expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1', [name])).toBe(0)
  })

  it.each<Ctx>(['tenant', 'agent'])('A6 (%s context): tenant A cannot move its own token to tenant B (the row keeps tenant A)', async (ctx) => {
    const row = await db.pool.query("INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, 'read_only', 'tenant-a', 1) RETURNING id",
      [randomBytes(32).toString('hex'), nextId('own-move')])
    const id = row.rows[0].id
    const out = await attempt(ctx, "UPDATE api_tokens SET tenant_id = 'tenant-b' WHERE id = ?", [id])
    expect(out).not.toBe('allowed')
    expect(await count("SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND tenant_id = 'tenant-a'", [id])).toBe(1)
  })
})
