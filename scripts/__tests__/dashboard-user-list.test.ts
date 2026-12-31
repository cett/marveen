// `npm run dashboard-user -- list` names each login's role and tenant, so the owner can confirm from the
// machine that a login is a global admin (role admin, tenant global) without opening the dashboard.
// The formatter is tested here; the list command itself runs on PostgreSQL in src/__tests__/pg/dashboard-user-cli.pg.test.ts.
import { describe, expect, it } from 'vitest'
import { formatUserLine, formatTenant } from '../../src/dashboard-user/format.js'

const CREATED = Date.UTC(2026, 9, 12, 8, 0, 0) / 1000

describe('formatUserLine', () => {
  const base = { username: 'person-a', role: 'admin', tenant_id: null, created_at: CREATED, disabled: 0 }

  it('names the role and a global tenant', () => {
    expect(formatUserLine(base)).toBe('person-a  role=admin  tenant=global  created 2026-10-12T08:00:00.000Z')
  })

  it('names a tenant by its id', () => {
    expect(formatUserLine({ ...base, username: 'user-b', role: 'agent', tenant_id: 'tenant-b' }))
      .toBe('user-b  role=agent  tenant=tenant-b  created 2026-10-12T08:00:00.000Z')
  })

  it('marks a disabled login and still shows what it would be', () => {
    expect(formatUserLine({ ...base, disabled: 1 })).toContain('person-a (disabled)  role=admin  tenant=global')
  })

  it('does not read an empty tenant id as a tenant', () => {
    expect(formatTenant('')).toBe('tenant=global')
    expect(formatTenant(undefined)).toBe('tenant=global')
    expect(formatTenant(null)).toBe('tenant=global')
  })

  it('tells an admin who belongs to a tenant from the global admin (the difference that matters)', () => {
    const tenantAdmin = formatUserLine({ ...base, tenant_id: 'tenant-b' })
    expect(tenantAdmin).toContain('role=admin')
    expect(tenantAdmin).not.toContain('tenant=global')
  })
})
