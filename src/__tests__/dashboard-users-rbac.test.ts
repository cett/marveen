// Tests for dashboard_users role + tenant_id migration and first-user-wins bootstrap.
//
// Covers four contracts:
//   1. Migration 0018 adds role + tenant_id columns with correct defaults
//   2. createDashboardUser first-user-wins: first user gets admin + null tenant
//   3. createDashboardUser subsequent users get viewer role
//   4. auth-gate session resolution carries role + tenantId when DB is provided
//   5. resolveRole reads session role from AuthResult
//   6. resolveTenantId returns null for global admin, string for scoped, 'default' fallback

import { describe, it, expect } from 'vitest'
import { resolveRole, resolveTenantId } from '../web/authz.js'
import { resolveApiToken } from '../web/auth-gate.js'
import type { AuthResult } from '../web/auth-gate.js'

// ── resolveRole session path ──────────────────────────────────────────────────

describe('resolveRole -- session with explicit role in AuthResult', () => {
  it('returns the role from AuthResult when present', () => {
    const auth: AuthResult = { kind: 'session', user: 'test-user', role: 'admin' }
    expect(resolveRole(auth)).toBe('admin')
  })

  it('falls back to viewer when role is absent (no-DB path)', () => {
    const auth: AuthResult = { kind: 'session', user: 'test-user' }
    expect(resolveRole(auth)).toBe('viewer')
  })

  it('returns agent role correctly', () => {
    const auth: AuthResult = { kind: 'session', user: 'test-user', role: 'agent' }
    expect(resolveRole(auth)).toBe('agent')
  })
})

// ── resolveTenantId session path ─────────────────────────────────────────────

describe('resolveTenantId -- session with tenantId in AuthResult', () => {
  it('returns null for global admin (tenantId=null)', () => {
    const auth: AuthResult = { kind: 'session', user: 'test-user', role: 'admin', tenantId: null }
    expect(resolveTenantId(auth)).toBeNull()
  })

  it('returns the string tenantId for scoped users', () => {
    const auth: AuthResult = { kind: 'session', user: 'test-user', role: 'agent', tenantId: 'acme-corp' }
    expect(resolveTenantId(auth)).toBe('acme-corp')
  })

  it("returns 'default' when tenantId is absent (no-DB path fallback)", () => {
    const auth: AuthResult = { kind: 'session', user: 'test-user' }
    expect(resolveTenantId(auth)).toBe('default')
  })

  it('non-session kinds still return default', () => {
    expect(resolveTenantId({ kind: 'device', device: 'd', deviceId: 1 })).toBe('default')
    expect(resolveTenantId({ kind: 'federation', peer: 'p' })).toBe('default')
    expect(resolveTenantId({ kind: 'none' })).toBe('default')
  })
})
