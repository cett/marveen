// Tenant hard-delete: DELETE /api/admin/tenants/:id -- the route.
// Covers:
//   1. Default tenant cannot be deleted (403)
//   2. Non-existent tenant returns 404
//   3. A repeated delete for an id whose vault secrets remain
//   4. Happy path: the cascade summary is returned, deleteTenant is called with the id
//   5. The file mirror of the dropped schedules is removed, and the vault-failure path keeps the committed part
// The cascade itself (api_tokens revoked, memories and their vec rows, pending approvals rejected before the delete,
// schedules, skills and their grants, workspace_docs, the rollback) runs on the real deleteTenant and is tested in
// tenant-delete-cleanup.test.ts and observability-tenant-admin-facade.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/password-hash.js', () => ({
  hashPassword: vi.fn().mockResolvedValue('$hash$'),
}))

vi.mock('../web/vault.js', () => ({ secretsExistForTenant: vi.fn().mockReturnValue(false) }))
// A tenant delete needs a dashboard session (a global admin): the cases here are that person; one case below is a bearer.
vi.mock('../web/approval-human-only.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/approval-human-only.js')>()),
  humanSessionOf: vi.fn().mockResolvedValue({ user: 'admin-user' }),
}))
vi.mock('../db.js', () => ({
  getDb: vi.fn().mockReturnValue({
    prepare: vi.fn().mockReturnValue({
      run: vi.fn().mockReturnValue({ lastInsertRowid: 1 }),
      get: vi.fn().mockReturnValue(null),
      all: vi.fn().mockReturnValue([]),
    }),
  }),
  createTenant: vi.fn(),
  getTenant: vi.fn(),
  listTenants: vi.fn(),
  updateTenant: vi.fn(),
  deleteTenant: vi.fn(),
  TenantDeleteNotPrivilegedError: class TenantDeleteNotPrivilegedError extends Error {},
  provisionDashboardUser: vi.fn(),
  getDashboardUserById: vi.fn(),
  listDashboardUsersFiltered: vi.fn(),
  adminPatchDashboardUser: vi.fn(),
  countActiveAdmins: vi.fn(),
  listPartnerSenders: vi.fn(),
  createPartnerSender: vi.fn(),
  disablePartnerSender: vi.fn(),
  listTenantAgentAvailability: vi.fn().mockResolvedValue([]),
  setTenantAgentAvailability: vi.fn(),
  syncVecMemoryDelete: vi.fn(),
  writeAdminAuditLog: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../web/auth-device-keys.js', () => ({
  listDeviceKeys: vi.fn().mockResolvedValue([]),
  assignDeviceKeyTenant: vi.fn().mockResolvedValue(true),
}))

vi.mock('../prompt-safety.js', () => ({
  sanitizeAgentIdent: vi.fn().mockImplementation((s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '')),
}))

vi.mock('../web/agent-config.js', () => ({
  isKnownAgent: vi.fn().mockReturnValue(false),
  listAgentNames: vi.fn().mockReturnValue([]),
}))

const mockRemoveFiles = vi.fn().mockReturnValue(0)
vi.mock('../web/scheduled-tasks-io.js', () => ({
  removeScheduledTaskFiles: (...a: unknown[]) => mockRemoveFiles(...a),
}))

vi.mock('../logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

import * as db from '../db.js'
import { secretsExistForTenant } from '../web/vault.js'
import { tryHandleAdminB2b } from '../web/routes/admin-b2b.js'
import { humanSessionOf } from '../web/approval-human-only.js'
import { normalizePath } from '../web/routes/versioning.js'

function makeAdminCtx(
  method: string,
  rawPath: string,
  body?: object,
): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as any
  req.method = method
  req.headers = {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${rawPath}`)
  const { path } = normalizePath(url.pathname)
  return {
    ctx: { req, res, path, method, url, role: 'admin', auth: { kind: 'session', user: 'admin-user' } } as RouteContext,
    out,
  }
}

const SAMPLE_TENANT: db.Tenant = {
  id: 'acme-corp',
  display_name: 'Acme Corp',
  created_at: 1787000000,
  disabled_at: null,
  main_agent_id: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(db.getDb).mockReturnValue({
    prepare: vi.fn().mockReturnValue({
      run: vi.fn().mockReturnValue({ lastInsertRowid: 1 }),
      get: vi.fn().mockReturnValue(null),
      all: vi.fn().mockReturnValue([]),
    }),
  } as any)
})

describe('DELETE /api/v1/admin/tenants/:id', () => {
  it('refuses a bearer (no dashboard session) before the tenant is read or deleted', async () => {
    vi.mocked(humanSessionOf).mockResolvedValueOnce(null)
    vi.mocked(db.getTenant).mockClear()
    vi.mocked(db.deleteTenant).mockClear()
    const { ctx, out } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
    await tryHandleAdminB2b(ctx)
    expect(out.status).toBe(403)
    expect(out.body.code).toBe('human_session_required')
    expect(vi.mocked(db.getTenant)).not.toHaveBeenCalled()
    expect(vi.mocked(db.deleteTenant)).not.toHaveBeenCalled()
  })

  it('returns 403 when trying to delete the default tenant', async () => {
    const { ctx, out } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/default')
    await tryHandleAdminB2b(ctx)
    expect(out.status).toBe(403)
    expect(out.body.error).toBe('forbidden')
    expect(vi.mocked(db.deleteTenant)).not.toHaveBeenCalled()
  })

  it('returns 404 when tenant does not exist', async () => {
    vi.mocked(db.getTenant).mockResolvedValue(undefined)
    const { ctx, out } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/no-such-tenant')
    await tryHandleAdminB2b(ctx)
    expect(out.status).toBe(404)
    expect(out.body.error).toBe('not_found')
    expect(vi.mocked(db.deleteTenant)).not.toHaveBeenCalled()
  })

  it('repeats the delete for an id with no tenant row when the vault still holds its secrets (the earlier vault write failed)', async () => {
    vi.mocked(db.getTenant).mockResolvedValue(undefined)
    vi.mocked(secretsExistForTenant).mockReturnValueOnce(true)
    vi.mocked(db.deleteTenant).mockResolvedValue({ memoriesDeleted: 0, secretsDeleted: 2, scheduleNames: [], purged: {}, exclusiveAgents: [] })
    const { ctx, out } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/half-gone')
    await tryHandleAdminB2b(ctx)
    expect(out.status).toBe(200)
    expect(out.body.secrets_deleted).toBe(2)
    expect(vi.mocked(db.deleteTenant)).toHaveBeenCalledWith('half-gone')
  })

  it('returns 200 with ok and cascade summary for a valid tenant', async () => {
    vi.mocked(db.getTenant).mockResolvedValue(SAMPLE_TENANT)
    vi.mocked(db.deleteTenant).mockResolvedValue({ memoriesDeleted: 7, secretsDeleted: 2, scheduleNames: [], purged: { token_usage: 3 }, exclusiveAgents: ['agent-x'] })
    const { ctx, out } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
    await tryHandleAdminB2b(ctx)
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
    expect(out.body.tenant_id).toBe('acme-corp')
    expect(out.body.memories_deleted).toBe(7)
    expect(out.body.secrets_deleted).toBe(2)
    // The cleanup counts and the orphaned agents are part of the answer, so the admin sees what is left to do.
    expect(out.body.purged).toEqual({ token_usage: 3 })
    expect(out.body.exclusive_agents).toEqual(['agent-x'])
  })

  it('removes the file mirror of exactly the schedules the tenant delete dropped', async () => {
    vi.mocked(db.getTenant).mockResolvedValue(SAMPLE_TENANT)
    vi.mocked(db.deleteTenant).mockResolvedValue({ memoriesDeleted: 0, secretsDeleted: 0, scheduleNames: ['job-a', 'job-b'], purged: {}, exclusiveAgents: [] })
    mockRemoveFiles.mockClear()
    const { ctx, out } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
    await tryHandleAdminB2b(ctx)
    expect(out.status).toBe(200)
    // Fix-revert proof: without the cleanup call the mirror would stay and a re-seed would resurrect the tasks.
    expect(mockRemoveFiles).toHaveBeenCalledWith(['job-a', 'job-b'])
  })

  describe('a vault failure after the commit', () => {
    // deleteTenant rejects with the file error and carries the committed part on it: the schedule names exist only
    // there (a repeated delete finds no rows), so the file mirror and the audit row must not wait for the vault.
    const vaultFailure = () => Object.assign(new Error('vault write failed'), {
      tenantDeleteSqlResult: { memoriesDeleted: 4, scheduleNames: ['job-a', 'job-b'], purged: { token_usage: 1 }, exclusiveAgents: ['agent-x'] },
    })

    it('still removes the file mirror of the schedules the committed delete dropped, writes the audit row and then fails', async () => {
      vi.mocked(db.getTenant).mockResolvedValue(SAMPLE_TENANT)
      vi.mocked(db.deleteTenant).mockRejectedValue(vaultFailure())
      vi.mocked(db.writeAdminAuditLog).mockClear()
      mockRemoveFiles.mockClear()
      const { ctx } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
      await expect(tryHandleAdminB2b(ctx)).rejects.toThrow('vault write failed')
      expect(mockRemoveFiles).toHaveBeenCalledWith(['job-a', 'job-b'])
      expect(vi.mocked(db.writeAdminAuditLog)).toHaveBeenCalledWith(
        expect.anything(), 'admin.tenant.delete', 'acme-corp',
        expect.objectContaining({ vault_purge_failed: true, memories_deleted: 4, schedules_deleted: 2, secrets_deleted: 0 }),
        expect.objectContaining({ actorIsSessionUser: expect.any(Boolean) }),
      )
    })

    it('a failing file cleanup does not hide the vault error', async () => {
      vi.mocked(db.getTenant).mockResolvedValue(SAMPLE_TENANT)
      vi.mocked(db.deleteTenant).mockRejectedValue(vaultFailure())
      mockRemoveFiles.mockImplementationOnce(() => { throw new Error('disk gone') })
      const { ctx } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
      await expect(tryHandleAdminB2b(ctx)).rejects.toThrow('vault write failed')
    })

    it('an error that carries no committed part (the transaction failed) does no cleanup and writes no audit row', async () => {
      vi.mocked(db.getTenant).mockResolvedValue(SAMPLE_TENANT)
      vi.mocked(db.deleteTenant).mockRejectedValue(new Error('constraint'))
      vi.mocked(db.writeAdminAuditLog).mockClear()
      mockRemoveFiles.mockClear()
      const { ctx } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
      await expect(tryHandleAdminB2b(ctx)).rejects.toThrow('constraint')
      expect(mockRemoveFiles).not.toHaveBeenCalled()
      expect(vi.mocked(db.writeAdminAuditLog)).not.toHaveBeenCalled()
    })
  })

  it('calls deleteTenant with the correct tenantId', async () => {
    vi.mocked(db.getTenant).mockResolvedValue(SAMPLE_TENANT)
    vi.mocked(db.deleteTenant).mockResolvedValue({ memoriesDeleted: 0, secretsDeleted: 0, scheduleNames: [], purged: {}, exclusiveAgents: [] })
    const { ctx } = makeAdminCtx('DELETE', '/api/v1/admin/tenants/acme-corp')
    await tryHandleAdminB2b(ctx)
    expect(vi.mocked(db.deleteTenant)).toHaveBeenCalledOnce()
    expect(vi.mocked(db.deleteTenant)).toHaveBeenCalledWith('acme-corp')
  })
})
