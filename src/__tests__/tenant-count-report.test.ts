// The weekly per-tenant count's report (src/db/tenant-counts.ts): the lines, the WARN line at 15 000 rows of one tenant in one table,
// the zero-row tenant, and the exit code (42 only for a finding). The read itself is covered on PostgreSQL in
// src/__tests__/pg/tenant-count.pg.test.ts.
import { describe, expect, it } from 'vitest'
import { buildTenantCountReport, TENANT_COUNT_EXIT_FINDINGS, TENANT_COUNT_WARN_AT, TENANT_COUNT_TABLES } from '../db/tenant-counts.js'

describe('the per-tenant count report', () => {
  it('the WARN line is 15 000 rows of one tenant in one table', () => {
    expect(TENANT_COUNT_WARN_AT).toBe(15000)
    expect(TENANT_COUNT_EXIT_FINDINGS).toBe(42)
    expect([...TENANT_COUNT_TABLES]).toEqual(['memories', 'artifacts', 'workspace_docs'])
  })

  it('prints one line per tenant with the three counts, and exits 0 below the line', () => {
    const r = buildTenantCountReport(['tenant-a', 'tenant-b'], {
      memories: { 'tenant-a': 12, 'tenant-b': 3 },
      artifacts: { 'tenant-a': 4 },
      workspace_docs: { 'tenant-b': 7 },
    })
    expect(r.exitCode).toBe(0)
    expect(r.lines).toEqual([
      'tenant tenant-a: memories 12, artifacts 4, workspace_docs 0',
      'tenant tenant-b: memories 3, artifacts 0, workspace_docs 7',
    ])
  })

  it('WARN at 15 000 rows of one tenant, and not at 14 999; the exit code is 42 for a WARN', () => {
    const at = buildTenantCountReport(['tenant-a'], { memories: { 'tenant-a': 15000 } })
    expect(at.exitCode).toBe(42)
    expect(at.lines).toContain('WARN tenant tenant-a: memories 15000 rows (warn at 15000)')
    const below = buildTenantCountReport(['tenant-a'], { memories: { 'tenant-a': 14999 } })
    expect(below.exitCode).toBe(0)
    expect(below.lines.some((l) => l.startsWith('WARN'))).toBe(false)
  })

  it('a tenant with zero rows prints zeros in every table', () => {
    const r = buildTenantCountReport(['empty-tenant'], {})
    expect(r.exitCode).toBe(0)
    expect(r.lines).toEqual(['tenant empty-tenant: memories 0, artifacts 0, workspace_docs 0'])
  })

  it('a tenant that has rows but is not in the tenants table is listed and WARNs like the others', () => {
    const r = buildTenantCountReport(['tenant-a'], { memories: { 'orphan-tenant': 15000 } })
    expect(r.exitCode).toBe(42)
    expect(r.lines).toContain('WARN tenant orphan-tenant: memories 15000 rows (warn at 15000)')
    expect(r.lines).toContain('tenant orphan-tenant: memories 15000, artifacts 0, workspace_docs 0')
  })

  it('the output names tenant ids and counts only', () => {
    const r = buildTenantCountReport(['tenant-a'], { memories: { 'tenant-a': 15000 } })
    expect(r.lines.join('\n')).toMatch(/^[\w\s:,()-]+$/m)
  })
})
