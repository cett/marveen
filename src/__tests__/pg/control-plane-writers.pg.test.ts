// The control-plane writer matrix, first half (E0): four authority tables (api_tokens, approvals, egress_allowlist,
// cost_budgets) x two request contexts (a tenant, an agent of that tenant) x INSERT and UPDATE. Every cell runs the real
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

    // The new version of the row is an admin row, so revoking or editing an EXISTING admin token is refused too: the revoke of
    // an admin token is a privileged act (the named job of the route), exactly like its mint and its rotation.
    it.each<Ctx>(['tenant', 'agent'])('UPDATE an existing admin token (revoke) from a %s context: refused (42501), still active', async (ctx) => {
      const { id } = await mkRow('probe-admin', 'admin')
      expect(await attempt(ctx, 'UPDATE api_tokens SET revoked_at = 5 WHERE id = ?', [id])).toBe('refused:42501')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND revoked_at IS NULL', [id])).toBe(1)
    })

    // WITH CHECK looks at the NEW version of the row only. Lowering an admin token to a non-admin role leaves no admin row, so
    // this migration does not block it (it removes authority, it does not raise it). Pinned as measured, not as a goal.
    it.each<Ctx>(['tenant', 'agent'])('UPDATE an admin token DOWN to read_only from a %s context: allowed (the new version is not an admin row)', async (ctx) => {
      const { id } = await mkRow('probe-down', 'admin')
      expect(await attempt(ctx, "UPDATE api_tokens SET role = 'read_only' WHERE id = ?", [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'read_only'])).toBe(1)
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

    it.each<Ctx>(['tenant', 'agent'])('DELETE of an admin token from a %s context: unchanged by this migration (allowed: the check applies to writes that leave a row)', async (ctx) => {
      const { id } = await mkRow('probe-del', 'admin')
      expect(await attempt(ctx, 'DELETE FROM api_tokens WHERE id = ?', [id])).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1', [id])).toBe(0)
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
      }
    })
  })

  describe('approvals', () => {
    it.each<Ctx>(['tenant', 'agent'])('INSERT a pending approval from a %s context: allowed', async (ctx) => {
      const id = nextId('ap')
      const out = await attempt(ctx, "INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id) VALUES (?, ?, 'probe', 'probe', 'pending', 1, ?)",
        [id, AGENT, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM approvals WHERE id = $1', [id])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a pending approval to approved from a %s context: allowed (the self-approval gap)', async (ctx) => {
      const id = nextId('ap')
      await db.pool.query("INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id) VALUES ($1, $2, 'probe', 'probe', 'pending', 1, $3)", [id, AGENT, TENANT])
      const out = await attempt(ctx, "UPDATE approvals SET status = 'approved', resolved_via = 'dashboard_session' WHERE id = ?", [id])
      expect(out).toBe('allowed')
      expect(await count("SELECT COUNT(*) AS n FROM approvals WHERE id = $1 AND status = 'approved'", [id])).toBe(1)
    })
  })

  describe('egress_allowlist', () => {
    it.each<Ctx>(['tenant', 'agent'])('INSERT a domain entry from a %s context: allowed', async (ctx) => {
      const value = `${nextId('host')}.example.invalid`
      const out = await attempt(ctx, "INSERT INTO egress_allowlist (value, type, added_by, tenant_id) VALUES (?, 'domain', 'probe', ?)", [value, TENANT])
      expect(out).toBe('allowed')
      expect(await count("SELECT COUNT(*) AS n FROM egress_allowlist WHERE value = $1 AND tenant_id = 'tenant-a'", [value])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE an entry value from a %s context: allowed', async (ctx) => {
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
    it.each<Ctx>(['tenant', 'agent'])('INSERT a budget from a %s context: allowed', async (ctx) => {
      const id = nextId('cb')
      const out = await attempt(ctx, "INSERT INTO cost_budgets (id, name, amount, tenant_id) VALUES (?, 'probe', 1000, ?)", [id, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM cost_budgets WHERE id = $1 AND tenant_id = $2', [id, TENANT])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a budget amount from a %s context: allowed', async (ctx) => {
      const id = nextId('cb')
      await db.pool.query("INSERT INTO cost_budgets (id, name, amount, tenant_id) VALUES ($1, 'probe', 1000, $2)", [id, TENANT])
      const out = await attempt(ctx, 'UPDATE cost_budgets SET amount = 2000 WHERE id = ? AND tenant_id = ?', [id, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM cost_budgets WHERE id = $1 AND amount = 2000', [id])).toBe(1)
    })
  })

  describe('vault_secret_acl', () => {
    it.each<Ctx>(['tenant', 'agent'])('INSERT a grant from a %s context: allowed', async (ctx) => {
      const secret = nextId('vs')
      const out = await attempt(ctx, 'INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES (?, ?, ?)', [secret, TENANT, AGENT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM vault_secret_acl WHERE vault_secret_id = $1', [secret])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('DELETE a grant from a %s context: allowed', async (ctx) => {
      const secret = nextId('vs')
      await db.pool.query('INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES ($1, $2, $3)', [secret, TENANT, AGENT])
      const out = await attempt(ctx, 'DELETE FROM vault_secret_acl WHERE tenant_id = ? AND vault_secret_id = ?', [TENANT, secret])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM vault_secret_acl WHERE vault_secret_id = $1', [secret])).toBe(0)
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
