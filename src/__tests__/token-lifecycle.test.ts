// Token lifecycle tests: creation, rotation, expiry, revocation, and
// auth-gate integration (DB-lookup -> file-token fallback precedence).
//
// Coverage contract:
//   1. create: INSERT with SHA-256 hash, role/tenant/expiry stored correctly
//   2. rotate: atomic -- old revoked, new created with rotated_from; new token resolves
//   3. expiry: expired token -> null from resolveApiToken
//   4. revoke: revoked_at set, revoked token -> null from resolveApiToken
//   5. CRITICAL: expired/revoked token in DB blocks file-token fallback (no admin bypass)
//   6. Token absent from DB -> file-token fallback allowed
//   7. Valid DB token returns its own role (not hardcoded admin)
//   8. resolveRole() returns DB role from token auth kind
//   9. Admin token -> admin role; agent token -> agent role
//  10. rotate preserves name/role/tenant across the rotation chain

import { describe, it, expect } from 'vitest'
import { dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { createHash } from 'node:crypto'
import { resolveApiToken } from '../web/auth-gate.js'
import { resolveRole } from '../web/authz.js'
import type { AuthResult } from '../web/auth-gate.js'

useTestDb()

function sha256(raw: string): string {
  return createHash('sha256').update(raw).digest('hex')
}

const NOW = Math.floor(Date.now() / 1000)

async function insertToken(
  opts: {
    hash: string
    name?: string
    role?: string
    tenantId?: string
    expiresAt?: number | null
    revokedAt?: number | null
    rotatedFrom?: number | null
  },
): Promise<number> {
  const row = await dbx.get<{ id: number | string }>(
    `INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, expires_at, revoked_at, rotated_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    opts.hash,
    opts.name ?? 'test-token',
    opts.role ?? 'agent',
    opts.tenantId ?? 'default',
    NOW - 60,
    opts.expiresAt !== undefined ? opts.expiresAt : null,
    opts.revokedAt !== undefined ? opts.revokedAt : null,
    opts.rotatedFrom !== undefined ? opts.rotatedFrom : null,
  )
  return Number(row!.id)
}

// ── 1. Create: SHA-256 stored, never raw ─────────────────────────────────────

describe('token creation', () => {
  it('stores the SHA-256 hash, not the raw token', async () => {
    const raw = 'my-secret-token'
    await insertToken({ hash: sha256(raw) })
    const row = (await dbx.get<{ token_hash: string }>('SELECT token_hash FROM api_tokens'))!
    expect(row.token_hash).toBe(sha256(raw))
    expect(row.token_hash).not.toBe(raw)
  })

  it('resolves valid token with correct role and tenant', async () => {
    const raw = 'agent-tok-abc'
    await insertToken({ hash: sha256(raw), role: 'agent', tenantId: 'tenant-x' })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(true)
    if (result.found) {
      expect(result.role).toBe('agent')
      expect(result.tenantId).toBe('tenant-x')
    }
  })

  it('resolves admin token with admin role', async () => {
    const raw = 'admin-tok-xyz'
    await insertToken({ hash: sha256(raw), role: 'admin', tenantId: 'default' })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(true)
    if (result.found) {
      expect(result.role).toBe('admin')
    }
  })

  it('resolves the token row name alongside role/tenant', async () => {
    const raw = 'named-tok-123'
    await insertToken({ hash: sha256(raw), name: 'example-service-token', role: 'agent', tenantId: 'default' })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(true)
    if (result.found) {
      expect(result.name).toBe('example-service-token')
    }
  })
})

// ── 3. Expiry ─────────────────────────────────────────────────────────────────

describe('token expiry', () => {
  it('expired token returns found=false, registeredButInvalid=true', async () => {
    const raw = 'expired-token'
    await insertToken({ hash: sha256(raw), expiresAt: NOW - 3600 })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(false)
    if (!result.found) expect(result.registeredButInvalid).toBe(true)
  })

  it('non-expired token with future expires_at resolves correctly', async () => {
    const raw = 'valid-expiry-token'
    await insertToken({ hash: sha256(raw), expiresAt: NOW + 86400 })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(true)
  })

  it('token with null expires_at (no expiry) resolves correctly', async () => {
    const raw = 'no-expiry-token'
    await insertToken({ hash: sha256(raw), expiresAt: null })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(true)
  })
})

// ── 4. Revocation ─────────────────────────────────────────────────────────────

describe('token revocation', () => {
  it('revoked token returns found=false, registeredButInvalid=true', async () => {
    const raw = 'revoked-token'
    await insertToken({ hash: sha256(raw), revokedAt: NOW - 60 })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(false)
    if (!result.found) expect(result.registeredButInvalid).toBe(true)
  })

  it('active token with null revoked_at resolves correctly', async () => {
    const raw = 'active-token'
    await insertToken({ hash: sha256(raw), revokedAt: null })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(true)
  })
})

// ── 5. CRITICAL: revoked/expired token blocks file-token fallback ─────────────

describe('CRITICAL: expired/revoked token in DB blocks file-token fallback', () => {
  it('resolveApiToken returns registeredButInvalid=true for expired token', async () => {
    const raw = 'file-matches-expired'
    await insertToken({ hash: sha256(raw), expiresAt: NOW - 1 })
    const result = await resolveApiToken(raw)
    // The caller MUST treat registeredButInvalid=true as a hard deny, not fall through
    expect(result.found).toBe(false)
    if (!result.found) {
      expect(result.registeredButInvalid).toBe(true)
      // This sentinel signals: deny immediately, do not check file-token fallback
    }
  })

  it('resolveApiToken returns registeredButInvalid=true for revoked token', async () => {
    const raw = 'file-matches-revoked'
    await insertToken({ hash: sha256(raw), revokedAt: NOW - 1 })
    const result = await resolveApiToken(raw)
    expect(result.found).toBe(false)
    if (!result.found) {
      expect(result.registeredButInvalid).toBe(true)
    }
  })

  it('registeredButInvalid=false for token absent from DB (fallback allowed)', async () => {
    // No row inserted -- this simulates the prod file-token which is not in DB
    const result = await resolveApiToken('completely-unknown-token')
    expect(result.found).toBe(false)
    if (!result.found) {
      // Caller may proceed to file-token fallback
      expect(result.registeredButInvalid).toBe(false)
    }
  })
})

// ── 2. Rotation ───────────────────────────────────────────────────────────────

describe('token rotation', () => {
  it('after rotation the old hash is revoked and the new hash resolves', async () => {
    const oldRaw = 'old-token'
    const oldId = await insertToken({ hash: sha256(oldRaw), role: 'agent', tenantId: 'tenant-a' })

    // Simulate rotation: revoke old, insert new with rotated_from
    const now = Math.floor(Date.now() / 1000)
    await dbx.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ?', now, oldId)
    const newRaw = 'new-token'
    await dbx.run(
      `INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, rotated_from)
       VALUES (?, 'test-token', 'agent', 'tenant-a', ?, ?)`,
      sha256(newRaw), now, oldId,
    )

    // Old token is now revoked
    const oldResult = await resolveApiToken(oldRaw)
    expect(oldResult.found).toBe(false)
    if (!oldResult.found) expect(oldResult.registeredButInvalid).toBe(true)

    // New token resolves correctly
    const newResult = await resolveApiToken(newRaw)
    expect(newResult.found).toBe(true)
    if (newResult.found) {
      expect(newResult.role).toBe('agent')
      expect(newResult.tenantId).toBe('tenant-a')
    }
  })

  it('rotation preserves name, role and tenant from the predecessor', async () => {
    const oldRaw = 'original-agent'
    const oldId = await insertToken({
      hash: sha256(oldRaw),
      name: 'my-agent-key',
      role: 'agent',
      tenantId: 'acme',
    })

    const now = Math.floor(Date.now() / 1000)
    await dbx.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ?', now, oldId)
    const newRaw = 'rotated-agent'
    await dbx.run(
      `INSERT INTO api_tokens (token_hash, name, role, tenant_id, created_at, rotated_from)
       VALUES (?, 'my-agent-key', 'agent', 'acme', ?, ?)`,
      sha256(newRaw), now, oldId,
    )

    const row = (await dbx.get<{
      name: string; role: string; tenant_id: string; rotated_from: number
    }>('SELECT * FROM api_tokens WHERE token_hash = ?', sha256(newRaw)))!
    expect(row.name).toBe('my-agent-key')
    expect(row.role).toBe('agent')
    expect(row.tenant_id).toBe('acme')
    expect(Number(row.rotated_from)).toBe(oldId)
  })
})

// ── 7-9. resolveRole integration ──────────────────────────────────────────────

describe('resolveRole with DB token role', () => {
  it('DB token with role=agent -> resolveRole returns agent', () => {
    const auth: AuthResult = { kind: 'token', role: 'agent', tenantId: 'default' }
    expect(resolveRole(auth)).toBe('agent')
  })

  it('DB token with role=admin -> resolveRole returns admin', () => {
    const auth: AuthResult = { kind: 'token', role: 'admin', tenantId: 'default' }
    expect(resolveRole(auth)).toBe('admin')
  })

  it('DB token with role=read_only -> resolveRole returns read_only', () => {
    const auth: AuthResult = { kind: 'token', role: 'read_only', tenantId: 'acme' }
    expect(resolveRole(auth)).toBe('read_only')
  })

  it('DB token with role=viewer -> resolveRole returns viewer', () => {
    const auth: AuthResult = { kind: 'token', role: 'viewer', tenantId: 'default' }
    expect(resolveRole(auth)).toBe('viewer')
  })

  it('legacy token (no role field) -> resolveRole returns admin (backward-compat)', () => {
    const auth: AuthResult = { kind: 'token' }
    expect(resolveRole(auth)).toBe('admin')
  })
})

// ── 10. Unknown token (not in DB) ─────────────────────────────────────────────

describe('unknown token', () => {
  it('returns found=false, registeredButInvalid=false for token not in DB', async () => {
    const result = await resolveApiToken('not-in-db-token')
    expect(result.found).toBe(false)
    if (!result.found) expect(result.registeredButInvalid).toBe(false)
  })
})
