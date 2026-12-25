// Two requests that create the same user name at the same time: both pass the "name is free" check
// while they hash the password, the second INSERT loses on the UNIQUE index. The route answers 409 for
// the loser (one 201, one 409, one row), on both create routes. The hash is held back until two callers
// are inside it, so every run has the race instead of hoping the scheduler produces it.
// PostgreSQL only (ported list): the two requests run on two pool connections, so the loser really waits on the
// unique index of the winner's uncommitted insert, not on a shared single connection.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'

const gate = vi.hoisted(() => ({ expected: 1, entered: 0, waiters: [] as Array<() => void> }))

vi.mock('../web/password-hash.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/password-hash.js')>()),
  hashPassword: async () => {
    gate.entered++
    if (gate.entered >= gate.expected) {
      for (const release of gate.waiters.splice(0)) release()
    } else {
      await new Promise<void>((resolve) => gate.waiters.push(resolve))
    }
    return '$hash$'
  },
}))

import { useTestDb, testDdl, seedDbx } from './helpers/with-test-db.js'
import { createDashboardUser } from '../db.js'
import { createSession, _clearSessionCacheForTest } from '../web/auth-sessions.js'
import { SESSION_COOKIE_NAME } from '../web/auth-gate.js'
import { tryHandleAuth } from '../web/routes/auth.js'
import { tryHandleAdminB2b } from '../web/routes/admin-b2b.js'
import { isUniqueViolationOn } from '../web/unique-violation.js'

const { dbx } = useTestDb()

const PASSWORD = 'another-long-password-2'
let cookie: string

beforeEach(async () => {
  gate.expected = 1
  gate.entered = 0
  gate.waiters = []
  _clearSessionCacheForTest()
  const owner = await createDashboardUser('owner', '$hash$') // the first user: global admin
  cookie = await createSession({ userId: owner.id, username: owner.username })
})

async function call(method: string, path: string, body: object) {
  // a real stream: the body is there whenever the route starts reading, whatever database call came first
  const buf = Buffer.from(JSON.stringify(body))
  const req = Object.assign(Readable.from([buf]), {
    method, headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
  }) as any
  const out = { status: 200, body: null as any }
  const res = {
    setHeader() {},
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b?.toString() || '{}') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = {
    req, res, path: url.pathname, method, url, auth: { kind: 'session', user: 'owner' }, role: 'admin', tenantId: null,
  } as unknown as RouteContext
  const handled = (await tryHandleAuth(ctx)) || (await tryHandleAdminB2b(ctx))
  expect(handled).toBe(true)
  return out
}

const rowsNamed = async (name: string): Promise<number> =>
  Number((await dbx.get<{ c: number }>('SELECT COUNT(*) AS c FROM dashboard_users WHERE lower(username) = lower(?)', name))!.c)

// The negative control's failure: a trigger that refuses every insert with its own message (not a unique violation).
async function blockUserInsert(): Promise<void> {
  await testDdl(dbx, `
    CREATE FUNCTION block_user_insert_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'insert blocked'; END $$;
    CREATE TRIGGER block_user_insert BEFORE INSERT ON dashboard_users FOR EACH ROW EXECUTE FUNCTION block_user_insert_fn();
  `)
}

describe('POST /api/auth/users, two requests with one name', () => {
  it('creates one user, answers the other with 409 and leaves one row', async () => {
    gate.expected = 2
    const outs = await Promise.all([
      call('POST', '/api/auth/users', { username: 'newuser', password: PASSWORD }),
      call('POST', '/api/auth/users', { username: 'newuser', password: PASSWORD }),
    ])
    expect(gate.entered).toBe(2) // both were past the free-name check when they hashed
    expect(outs.map((o) => o.status).sort()).toEqual([201, 409])
    expect(outs.find((o) => o.status === 409)!.body).toEqual({ error: 'conflict' })
    expect(await rowsNamed('newuser')).toBe(1)
  })

  it('treats names that differ only in case as the same name', async () => {
    gate.expected = 2
    const names = ['Newuser', 'newuser']
    const outs = await Promise.all(names.map((username) => call('POST', '/api/auth/users', { username, password: PASSWORD })))
    expect(outs.map((o) => o.status).sort()).toEqual([201, 409])
    expect(await rowsNamed('newuser')).toBe(1)
    // Either spelling may win: the stored name is the spelling of the request that got the 201, and the 409 carries the conflict.
    const winnerName = names[outs.findIndex((o) => o.status === 201)]
    const stored = await dbx.all<{ username: string }>('SELECT username FROM dashboard_users WHERE lower(username) = ?', 'newuser')
    expect(stored.map((r) => r.username)).toEqual([winnerName])
    expect(outs.find((o) => o.status === 201)!.body.user.username).toBe(winnerName)
    expect(outs.find((o) => o.status === 409)!.body).toEqual({ error: 'conflict' })
  })

  it('still answers 409 for the plain repeat (the check before the hash)', async () => {
    expect((await call('POST', '/api/auth/users', { username: 'newuser', password: PASSWORD })).status).toBe(201)
    expect((await call('POST', '/api/auth/users', { username: 'newuser', password: PASSWORD })).status).toBe(409)
    expect(await rowsNamed('newuser')).toBe(1)
  })

  it('does not turn another insert failure into a 409 (negative control)', async () => {
    await blockUserInsert()
    await expect(call('POST', '/api/auth/users', { username: 'newuser', password: PASSWORD })).rejects.toThrow(/insert blocked/)
    expect(await rowsNamed('newuser')).toBe(0)
  })
})

describe('POST /api/admin/users, two requests with one name', () => {
  const body = { username: 'newadmin', password: PASSWORD, role: 'admin' }

  it('creates one user, answers the other with 409 and leaves one row', async () => {
    gate.expected = 2
    const outs = await Promise.all([call('POST', '/api/admin/users', body), call('POST', '/api/admin/users', body)])
    expect(gate.entered).toBe(2)
    expect(outs.map((o) => o.status).sort()).toEqual([201, 409])
    expect(outs.find((o) => o.status === 409)!.body).toMatchObject({ error: 'conflict', field: 'username' })
    expect(await rowsNamed('newadmin')).toBe(1)
    // The two bodies are identical, so whichever request won, the stored row is the one the 201 describes.
    expect(await dbx.get("SELECT role FROM dashboard_users WHERE username = 'newadmin'")).toEqual({ role: 'admin' })
  })

  it('does not turn another insert failure into a 409 (negative control)', async () => {
    await blockUserInsert()
    await expect(call('POST', '/api/admin/users', body)).rejects.toThrow(/insert blocked/)
    expect(await rowsNamed('newadmin')).toBe(0)
  })
})

describe('isUniqueViolationOn', () => {
  // The driver's own errors, not hand-made objects: a duplicate name (the unique index on lower(username)), and a
  // CHECK violation (another error code, same table) for the cells that must NOT match.
  const caught = (p: Promise<unknown>): Promise<unknown> => p.then(
    () => { throw new Error('the write was expected to fail') },
    (err: unknown) => err,
  )

  it('matches the named column of a real duplicate name, and not another column', async () => {
    await seedDbx(dbx).run('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, ?, 1, 1)', 'taken', '$hash$')
    const dup = await caught(dbx.run('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, ?, 1, 1)', 'TAKEN', '$hash$'))
    expect(isUniqueViolationOn(dup, 'dashboard_users.username')).toBe(true)
    expect(isUniqueViolationOn(dup, 'dashboard_users.email')).toBe(false)
  })

  it('does not match another constraint kind (a CHECK violation of the same table), a plain error or a non-error', async () => {
    const check = await caught(dbx.run("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, role) VALUES (?, ?, 1, 1, 'nobody')", 'checked', '$hash$'))
    expect(isUniqueViolationOn(check, 'dashboard_users.username')).toBe(false)
    expect(isUniqueViolationOn(new Error('duplicate key value violates unique constraint "dashboard_users_username_key"'), 'dashboard_users.username')).toBe(false)
    expect(isUniqueViolationOn('duplicate key value violates unique constraint "dashboard_users_username_key"', 'dashboard_users.username')).toBe(false)
  })
})
