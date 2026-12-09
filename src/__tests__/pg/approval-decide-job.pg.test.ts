// The decision write of an approval (E2-a): `resolveApproval` opens the named job `approval-decide` INSIDE the db function, with a
// scope read from the AMBIENT context first. NO policy changed in this commit, so every cell below runs against the same
// row-level security as before; what these cells pin is the scope in the CODE and in the SQL:
//   tenant   decides a row of its own tenant only (the UPDATE carries the tenant, so another tenant's row is "not found")
//   admin / system   decide a row of any tenant (the row's own tenant is named in the SQL)
//   agent, viewer, public, no context   throw, and nothing is written
// Neutral fixtures only (tenant-a, tenant-b, agent-a). Rows are seeded and read through the admin pool.
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { D2_JOBS, runAs, getDbContextStats, resetDbContextStats } from '../../db/context.js'
import { ApprovalDecideScopeError, decideApprovalInTenant, resolveApproval } from '../../db/vault.js'

let db: PgTestDb
let seq = 0
const nextId = () => `ap-decide-${++seq}-${randomBytes(3).toString('hex')}`

beforeAll(async () => {
  db = await createPgTestDb()
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a', 'Tenant A', 1), ('tenant-b', 'Tenant B', 1) ON CONFLICT DO NOTHING")
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

async function seed(tenant: string, timeoutAt: number | null = null): Promise<string> {
  const id = nextId()
  await db.pool.query(
    "INSERT INTO approvals (id, agent_id, category, action_description, status, requested_at, tenant_id, timeout_at) VALUES ($1, 'agent-a', 'probe', 'probe', 'pending', 1, $2, $3)",
    [id, tenant, timeoutAt])
  return id
}

const state = async (id: string) => (await db.pool.query('SELECT status, resolved_by, resolved_via, tenant_id FROM approvals WHERE id = $1', [id])).rows[0] as
  { status: string; resolved_by: string | null; resolved_via: string | null; tenant_id: string }

const decide = (id: string, status: 'approved' | 'rejected' | 'timeout' = 'approved') =>
  resolveApproval(id, status, 'human:session:person-a', null, 'dashboard_session')

describe('approval decision job (E2-a): the scope comes from the ambient context', () => {
  describe('tenant context', () => {
    it('decides a pending approval of its own tenant: approved, with the resolver and the way recorded', async () => {
      const id = await seed('tenant-a')
      expect(await runAs.tenant('tenant-a', () => decide(id))).toBe(true)
      expect(await state(id)).toMatchObject({ status: 'approved', resolved_by: 'human:session:person-a', resolved_via: 'dashboard_session' })
    })

    it.each(['approved', 'rejected', 'timeout'] as const)('records the status %s for its own tenant', async (status) => {
      const id = await seed('tenant-a')
      expect(await runAs.tenant('tenant-a', () => decide(id, status))).toBe(true)
      expect((await state(id)).status).toBe(status)
    })

    it('does NOT decide an approval of another tenant: false, the row stays pending', async () => {
      const id = await seed('tenant-b')
      expect(await runAs.tenant('tenant-a', () => decide(id))).toBe(false)
      expect(await state(id)).toMatchObject({ status: 'pending', resolved_by: null, tenant_id: 'tenant-b' })
    })

    it('an unknown id: false', async () => {
      expect(await runAs.tenant('tenant-a', () => decide('ap-does-not-exist'))).toBe(false)
    })
  })

  // The scope must be in the SQL itself, not only in what the policy hides today: the statement run in a context that sees
  // every row (system), with the WRONG tenant, must change nothing. A refactor that drops the tenant from the UPDATE turns this red.
  describe('the decision UPDATE names its tenant', () => {
    it('decideApprovalInTenant with the tenant of the row decides it', async () => {
      const id = await seed('tenant-b')
      expect(await runAs.system('probe-job', () => decideApprovalInTenant('tenant-b', id, 'approved', 'person-a', null, 'dashboard_session'))).toBe(true)
      expect((await state(id)).status).toBe('approved')
    })

    it('decideApprovalInTenant with ANOTHER tenant, run where every row is visible, decides nothing', async () => {
      const id = await seed('tenant-b')
      expect(await runAs.system('probe-job', () => decideApprovalInTenant('tenant-a', id, 'approved', 'person-a', null, 'dashboard_session'))).toBe(false)
      expect((await state(id)).status).toBe('pending')
    })
  })

  describe('admin and system context', () => {
    it.each(['tenant-a', 'tenant-b'])('an admin context decides an approval of %s', async (tenant) => {
      const id = await seed(tenant)
      expect(await runAs.admin('probe-admin', () => decide(id))).toBe(true)
      expect(await state(id)).toMatchObject({ status: 'approved', tenant_id: tenant })
    })

    it('a system context decides an approval of any tenant', async () => {
      const id = await seed('tenant-b')
      expect(await runAs.system('probe-system', () => decide(id, 'rejected'))).toBe(true)
      expect((await state(id)).status).toBe('rejected')
    })

    it('an unknown id: false, nothing thrown', async () => {
      expect(await runAs.admin('probe-admin', () => decide('ap-does-not-exist'))).toBe(false)
    })
  })

  describe('every other context throws and writes nothing', () => {
    const cases: [string, <T>(fn: () => T) => T][] = [
      ['agent', (fn) => runAs.agent('agent-a', 'tenant-a', fn)],
      ['viewer', (fn) => runAs.viewer('probe-viewer', fn)],
      ['public', (fn) => runAs.public('probe-public', fn)],
      ['no context', (fn) => fn()],
    ]
    it.each(cases)('%s', async (_name, open) => {
      const id = await seed('tenant-a')
      await expect(open(() => decide(id))).rejects.toBeInstanceOf(ApprovalDecideScopeError)
      expect(await state(id)).toMatchObject({ status: 'pending', resolved_by: null, resolved_via: null })
    })

    it('an agent context cannot approve its OWN pending request (the self-approval gap, closed in the code path of the route)', async () => {
      const id = await seed('tenant-a')
      await expect(runAs.agent('agent-a', 'tenant-a', () => decide(id))).rejects.toThrow(/agent_context/)
      expect((await state(id)).status).toBe('pending')
    })
  })

  describe('the rules of the statement are unchanged', () => {
    it('a row that is no longer pending is not decided twice: false, the first decision stays', async () => {
      const id = await seed('tenant-a')
      expect(await runAs.admin('probe-admin', () => decide(id, 'rejected'))).toBe(true)
      expect(await runAs.admin('probe-admin', () => decide(id, 'approved'))).toBe(false)
      expect((await state(id)).status).toBe('rejected')
    })

    it('an approval past its deadline cannot be approved, but the timeout status can still be recorded', async () => {
      const id = await seed('tenant-a', 100)
      expect(await runAs.admin('probe-admin', () => decide(id, 'approved'))).toBe(false)
      expect((await state(id)).status).toBe('pending')
      expect(await runAs.admin('probe-admin', () => decide(id, 'timeout'))).toBe(true)
      expect((await state(id)).status).toBe('timeout')
    })
  })

  describe('the job is a sanctioned escalation', () => {
    it('a tenant context that decides runs in the named job and is not counted as an unexpected escalation', async () => {
      const id = await seed('tenant-a')
      resetDbContextStats()
      await runAs.tenant('tenant-a', () => decide(id))
      const stats = getDbContextStats()
      expect(stats.byJob[D2_JOBS.approvalDecide]).toBeGreaterThan(0)
      expect(stats.escalations).toBe(0)
    })
  })
})
