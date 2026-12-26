import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import { createDashboardUser, dbx } from '../db.js'
import {
  createSession,
  resolveSession,
  revokeSession,
  revokeAllForUser,
  revokeAllSessions,
  listUserSessions,
  sweepExpiredSessions,
  _clearSessionCacheForTest,
  _cacheForTest,
} from '../web/auth-sessions.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

const DAY = 24 * 60 * 60 * 1000

async function makeUser(name: string) {
  return createDashboardUser(name, '$scrypt$ln=16,r=8,p=1$c2FsdA==$a2V5')
}

beforeEach(async () => {
  vi.useRealTimers()
  await dbx.exec('DELETE FROM auth_sessions; DELETE FROM dashboard_users')
  _clearSessionCacheForTest()
})

afterAll(() => {
  vi.useRealTimers()
})

describe('createSession / resolveSession', () => {
  it('mints a token that resolves to its user', async () => {
    const u = await makeUser('alice')
    const token = await createSession({ userId: u.id, username: u.username })
    expect(await resolveSession(token)).toEqual({ userId: u.id, username: 'alice' })
  })

  it('stores only sha256(token) at rest, never the raw token', async () => {
    const u = await makeUser('alice')
    const token = await createSession({ userId: u.id, username: u.username })
    const rows = (await dbx.all('SELECT id_hash FROM auth_sessions')) as { id_hash: string }[]
    expect(rows.length).toBe(1)
    expect(rows[0].id_hash).not.toBe(token)
    expect(rows[0].id_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('returns null for an unknown/empty token', async () => {
    expect(await resolveSession('nope')).toBeNull()
    expect(await resolveSession('')).toBeNull()
  })
})

describe('TTLs', () => {
  it('expires after 7 days idle despite a valid cookie', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const u = await makeUser('idle')
    const token = await createSession({ userId: u.id, username: u.username })
    vi.setSystemTime(new Date('2026-01-08T00:00:01Z')) // > 7 days later
    expect(await resolveSession(token)).toBeNull()
    // expired row is cleaned up
    expect(await dbx.get('SELECT COUNT(*) c FROM auth_sessions')).toEqual({ c: 0 })
  })

  it('expires after 30 days absolute even with continuous activity', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const u = await makeUser('active')
    const token = await createSession({ userId: u.id, username: u.username })
    // Keep touching it every 5 days (within idle TTL) for 31 days.
    for (let d = 5; d <= 29; d += 5) {
      vi.setSystemTime(new Date(2026, 0, 1 + d))
      expect(await resolveSession(token)).not.toBeNull()
    }
    vi.setSystemTime(new Date('2026-02-01T00:00:01Z')) // > 30 days from creation
    expect(await resolveSession(token)).toBeNull()
  })

  it('debounces last_seen writes to >= 60s apart', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const u = await makeUser('deb')
    const token = await createSession({ userId: u.id, username: u.username })
    const initial = ((await dbx.get('SELECT last_seen_at c FROM auth_sessions')) as { c: number }).c
    // 30s later: within debounce window -> no DB write
    vi.setSystemTime(new Date('2026-01-01T00:00:30Z'))
    await resolveSession(token)
    expect(((await dbx.get('SELECT last_seen_at c FROM auth_sessions')) as { c: number }).c).toBe(initial)
    // 61s later: past debounce -> DB write
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    await resolveSession(token)
    expect(((await dbx.get('SELECT last_seen_at c FROM auth_sessions')) as { c: number }).c).toBeGreaterThan(initial)
  })
})

describe('revocation', () => {
  it('revokes a single session', async () => {
    const u = await makeUser('rev')
    const token = await createSession({ userId: u.id, username: u.username })
    const other = await createSession({ userId: u.id, username: u.username })
    await revokeSession(token)
    // answered from the database, not the cache: the neighbour must survive in the table itself
    _clearSessionCacheForTest()
    expect(await resolveSession(token)).toBeNull()
    expect(await resolveSession(other)).not.toBeNull()
  })

  it('revokes all sessions of a user', async () => {
    const u = await makeUser('multi')
    const a = await createSession({ userId: u.id, username: u.username })
    const b = await createSession({ userId: u.id, username: u.username })
    const v = await makeUser('neighbour-a')
    const c = await createSession({ userId: v.id, username: v.username })
    await revokeAllForUser(u.id)
    _clearSessionCacheForTest()
    expect(await resolveSession(a)).toBeNull()
    expect(await resolveSession(b)).toBeNull()
    expect(await resolveSession(c)).not.toBeNull()
  })

  it('revokes all EXCEPT the caller when a token is spared', async () => {
    const u = await makeUser('spare')
    const keep = await createSession({ userId: u.id, username: u.username })
    const drop = await createSession({ userId: u.id, username: u.username })
    const v = await makeUser('neighbour-b')
    const c = await createSession({ userId: v.id, username: v.username })
    await revokeAllForUser(u.id, keep)
    _clearSessionCacheForTest()
    expect(await resolveSession(keep)).not.toBeNull()
    expect(await resolveSession(drop)).toBeNull()
    expect(await resolveSession(c)).not.toBeNull()
  })
})

// A table delete that rejects (a database error) must not leave the revoked session resolving from the cache until its
// TTL: the cache step of every revoke sits in a finally. The row stays (the delete failed), so the next request
// re-reads the table instead of trusting the evicted entry.
describe('revocation when the table delete rejects', () => {
  afterEach(() => { vi.restoreAllMocks() })

  const failDeletes = () => {
    const real = dbx.run.bind(dbx)
    vi.spyOn(dbx, 'run').mockImplementation(async (sql: string, ...p: unknown[]) => {
      // the single-session revoke is the PG function on PostgreSQL (app.auth_session_revoke), a DELETE on SQLite
      if (/^\s*DELETE FROM auth_sessions/i.test(sql) || /app\.auth_session_revoke\(/.test(sql)) throw new Error('database is locked')
      return real(sql, ...p)
    })
  }

  it('revokeSession evicts the cache entry and rethrows', async () => {
    const u = await makeUser('busy1')
    const token = await createSession({ userId: u.id, username: u.username })
    expect(_cacheForTest.size).toBe(1)
    failDeletes()
    await expect(revokeSession(token)).rejects.toThrow('database is locked')
    expect(_cacheForTest.size).toBe(0)
    expect(((await dbx.get('SELECT COUNT(*) c FROM auth_sessions')) as { c: number }).c).toBe(1)
  })

  it('revokeAllForUser evicts the user entries (sparing the exception) and rethrows', async () => {
    const u = await makeUser('busy2')
    const keep = await createSession({ userId: u.id, username: u.username })
    await createSession({ userId: u.id, username: u.username })
    const v = await makeUser('busy-neighbour')
    await createSession({ userId: v.id, username: v.username })
    expect(_cacheForTest.size).toBe(3)
    failDeletes()
    await expect(revokeAllForUser(u.id, keep)).rejects.toThrow('database is locked')
    expect(_cacheForTest.size).toBe(2)
  })

  it('revokeAllSessions clears the cache and rethrows', async () => {
    const u = await makeUser('busy3')
    await createSession({ userId: u.id, username: u.username })
    await createSession({ userId: u.id, username: u.username })
    expect(_cacheForTest.size).toBe(2)
    failDeletes()
    await expect(revokeAllSessions()).rejects.toThrow('database is locked')
    expect(_cacheForTest.size).toBe(0)
  })
})

describe('restart rehydration', () => {
  it('resolves an existing session after a fresh DB handle + empty cache', async () => {
    const u = await makeUser('persist')
    const token = await createSession({ userId: u.id, username: u.username })
    // Simulate a dashboard restart: drop the in-memory cache. The durable row must still resolve.
    // (The SQLite file reopen is gone with the SQLite side: a PG test has no file handle to reopen.)
    _clearSessionCacheForTest()
    expect(await resolveSession(token)).toEqual({ userId: u.id, username: 'persist' })
  })
})

describe('sweep + listing', () => {
  it('sweeps only expired rows', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const u = await makeUser('sweeper')
    const fresh = await createSession({ userId: u.id, username: u.username })
    // Insert a stale row directly (created + last_seen 40 days ago).
    const stale = Math.floor(new Date('2025-11-22T00:00:00Z').getTime() / 1000)
    await dbx.run('INSERT INTO auth_sessions (id_hash, user_id, username, created_at, last_seen_at) VALUES (?,?,?,?,?)', 'f'.repeat(64), u.id, u.username, stale, stale)
    expect(await sweepExpiredSessions()).toBe(1)
    expect(await resolveSession(fresh)).not.toBeNull()
  })

  it('lists a user sessions with hashed prefix only', async () => {
    const u = await makeUser('lister')
    await createSession({ userId: u.id, username: u.username }, { userAgent: 'test-agent' })
    const v = await makeUser('lister-neighbour')
    await createSession({ userId: v.id, username: v.username }, { userAgent: 'other-agent' })
    const list = await listUserSessions(u.id)
    expect(list.length).toBe(1)
    expect(list[0].idHashPrefix).toHaveLength(12)
    expect(list[0].userAgent).toBe('test-agent')
  })
})
