// Cells for "only a global admin changes which tenant an agent serves". Shared by the SQLite run
// (__tests__/served-set-gate.test.ts) and the PostgreSQL run as the app role (__tests__/pg/served-set-gate.pg.test.ts).
// The real tenant admin routes run in the context a request gives a dashboard session. Neutral fixtures. The caller of
// this module provides the mocks (config, agents).
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, it } from 'vitest'
import { createTenant, dbx, setTenantAgentAvailability } from '../../db.js'
import { runAs } from '../../db/context.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { answerRlsRefusal } from '../../web/rls-refusal-response.js'
import { tryHandleAdminB2b } from '../../web/routes/admin-b2b.js'
import type { RouteContext } from '../../web/routes/types.js'

export const GATE_AGENTS = ['agent-a', 'agent-c']

const inSystem = <T>(fn: () => Promise<T>): Promise<T> => runAs.system('served-set-gate-test', fn)

/** humanSessionOf for the suites below: a tenant delete looks the dashboard session up from the request itself. */
export const gateHumanSessionOf = (req: unknown): Promise<{ user: string } | null> =>
  Promise.resolve((req as { globalAdminSession?: boolean }).globalAdminSession ? { user: 'probe' } : null)

/** A dashboard session on the tenant admin routes: `tenantId` null is a global admin. */
async function asAdmin(tenantId: string | null, method: string, path: string, body?: unknown): Promise<number> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {}, globalAdminSession: tenantId === null })
  const out = { status: 200 }
  const res = { writeHead(s: number) { out.status = s }, end() {}, setHeader() {}, headersSent: false } as never
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req, res, path: url.pathname, method, url, role: 'admin', tenantId, auth: { kind: 'session', user: 'probe' } } as unknown as RouteContext
  try {
    await runAsRequest({ authenticated: true, role: 'admin', tenantId }, async () => await tryHandleAdminB2b(ctx))
  } catch (err) {
    if (!answerRlsRefusal(err, res, method, url.pathname)) throw err
  }
  return out.status
}

/** @param reset  empties the database before each cell */
export function defineServedSetGateCells(reset: () => Promise<void>): void {
  const state = () => inSystem(async () => ({
    tenants: await dbx.all('SELECT id, display_name, main_agent_id, disabled_at FROM tenants ORDER BY id'),
    served: await dbx.all('SELECT tenant_id, agent_id, enabled FROM tenant_agent_availability ORDER BY tenant_id, agent_id'),
  }))
  const AVAILABILITY = '/api/admin/agent-availability'

  describe('only a global admin changes which tenant an agent serves', () => {
    beforeEach(async () => {
      await reset()
      await inSystem(async () => {
        await createTenant('co-a', 'A')
        await createTenant('co-b', 'B')
      })
      await runAsRequest({ authenticated: true, role: 'admin', tenantId: null }, () => setTenantAgentAvailability('co-b', 'agent-c', true))
    })

    it.each([
      ['enable an agent for itself', 'PUT', AVAILABILITY, { tenant_id: 'co-a', agent_id: 'agent-a', enabled: true }],
      ['disable the agent of another tenant', 'PUT', AVAILABILITY, { tenant_id: 'co-b', agent_id: 'agent-c', enabled: false }],
      ['rename its own tenant', 'PATCH', '/api/admin/tenants/co-a', { display_name: 'Renamed' }],
      ['rename another tenant', 'PATCH', '/api/admin/tenants/co-b', { display_name: 'Taken' }],
      ['set the main agent of its own tenant', 'PATCH', '/api/admin/tenants/co-a', { main_agent_id: 'agent-a' }],
      ['disable a tenant together with a rename', 'PATCH', '/api/admin/tenants/co-b', { display_name: 'Taken', disabled: true }],
      ['disable another tenant', 'PATCH', '/api/admin/tenants/co-b', { disabled: true }],
      ['disable its own tenant', 'PATCH', '/api/admin/tenants/co-a', { disabled: true }],
      ['delete another tenant', 'DELETE', '/api/admin/tenants/co-b', undefined],
      ['delete its own tenant', 'DELETE', '/api/admin/tenants/co-a', undefined],
      ['learn whether a tenant exists', 'DELETE', '/api/admin/tenants/co-none', undefined],
    ])('a tenant admin may not %s', async (_label, method, path, body) => {
      const before = await state()
      const status = await asAdmin('co-a', method, path, body)
      expect({ status, state: await state() }).toEqual({ status: 403, state: before })
    })

    it('a global admin writes them as before', async () => {
      expect(await asAdmin(null, 'PUT', AVAILABILITY, { tenant_id: 'co-a', agent_id: 'agent-a', enabled: true })).toBe(200)
      expect(await asAdmin(null, 'PATCH', '/api/admin/tenants/co-b', { display_name: 'B2' })).toBe(200)
      expect(await asAdmin(null, 'PATCH', '/api/admin/tenants/co-b', { disabled: true })).toBe(200)
      expect(await asAdmin(null, 'DELETE', '/api/admin/tenants/co-b')).toBe(200)
    })
  })
}
