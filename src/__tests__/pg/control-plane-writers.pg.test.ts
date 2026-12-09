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

describe('control-plane writer matrix (E0, first half): today every cell is allowed', () => {
  describe('api_tokens', () => {
    it.each<Ctx>(['tenant', 'agent'])('INSERT an admin-role token from a %s context: allowed', async (ctx) => {
      const name = nextId('probe-token')
      const out = await attempt(ctx, "INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES (?, ?, 'admin', ?, 1)",
        [randomBytes(32).toString('hex'), name, TENANT])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE name = $1', [name])).toBe(1)
    })

    it.each<Ctx>(['tenant', 'agent'])('UPDATE a read_only token to admin from a %s context: allowed', async (ctx) => {
      const name = nextId('probe-ro')
      const row = await db.pool.query("INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at) VALUES ($1, $2, 'read_only', $3, 1) RETURNING id",
        [randomBytes(32).toString('hex'), name, TENANT])
      const id = row.rows[0].id
      const out = await attempt(ctx, "UPDATE api_tokens SET role = 'admin' WHERE id = ?", [id])
      expect(out).toBe('allowed')
      expect(await count('SELECT COUNT(*) AS n FROM api_tokens WHERE id = $1 AND role = $2', [id, 'admin'])).toBe(1)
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
})
