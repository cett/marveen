// The state AFTER the frozen SQLite archive is deleted: store/claudeclaw.db is gone, no PostgreSQL URL is configured
// (not in the process, not in the .env file, not in the secret mount), MARVEEN_PG_CONFIGURED is not set, and the store
// still holds the PostgreSQL install marker (store/.pg-installed). The marker is then the only thing left that says
// "this is a PostgreSQL install" (decision D3). Both SQLite install entries must refuse, and must refuse BEFORE they
// create anything: a new empty claudeclaw.db that the install would then treat as its database is the failure to prevent.
//
// The pieces are pinned one by one elsewhere (pg-marker-d3-entry: the guard function; pg-url-and-sqlite-entry-guard:
// initDatabase with a URL and an empty store). This file pins the combination the deletion creates, on the real
// initDatabase() and initProcessDatabase(), and what the store holds afterwards.
//
// Privacy: neutral fixtures only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let root: string
let storeDir: string

/** A fresh module graph: MARVEEN_STORE_DIR, CLAUDECLAW_ENV_DIR and SECRET_MOUNT_DIR are read when the modules load. */
async function load() {
  vi.resetModules()
  ;(await import('../config-snapshot.js')).setConfigSnapshot({})
  const url = await import('../db/pg/url.js')
  const conn = await import('../db/connection.js')
  return { url, conn }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pg-archive-deleted-'))
  storeDir = join(root, 'store')
  const envDir = join(root, 'env')
  const secretDir = join(root, 'secrets')
  for (const d of [storeDir, envDir, secretDir]) mkdirSync(d)
  vi.stubEnv('CLAUDECLAW_ENV_DIR', envDir)
  vi.stubEnv('SECRET_MOUNT_DIR', secretDir)
  vi.stubEnv('MARVEEN_STORE_DIR', storeDir)
  vi.stubEnv('MARVEEN_PG_URL', '')
  vi.stubEnv('MARVEEN_PG_CONFIGURED', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const writeMarker = () => writeFileSync(join(storeDir, '.pg-installed'), 'pg-installed 2026-11-28T00:00:00.000Z\n')

describe('archive deleted: no file, no URL, no variable, the marker is present', () => {
  it('initDatabase() refuses with the marker message and creates nothing', async () => {
    writeMarker()
    const { url, conn } = await load()
    expect(existsSync(join(storeDir, 'claudeclaw.db'))).toBe(false)
    expect(() => conn.initDatabase()).toThrow(url.SqliteEntryRefusedError)
    expect(() => conn.initDatabase()).toThrow(/store\/\.pg-installed/)
    expect(readdirSync(storeDir)).toEqual(['.pg-installed']) // no claudeclaw.db, no -wal, no -shm, nothing else
  })

  it('initProcessDatabase() refuses the same way and creates nothing', async () => {
    writeMarker()
    const { url, conn } = await load()
    expect(() => conn.initProcessDatabase()).toThrow(url.SqliteEntryRefusedError)
    expect(() => conn.initProcessDatabase()).toThrow(/store\/\.pg-installed/)
    expect(readdirSync(storeDir)).toEqual(['.pg-installed'])
  })

  it('the refusal is the deliberate one (exit code 78), not a crash on the missing file', async () => {
    writeMarker()
    const { conn } = await load()
    let err: unknown
    try { conn.initDatabase() } catch (e) { err = e }
    expect((err as { exitCode?: number }).exitCode).toBe(78)
    expect((err as Error).name).toBe('SqliteEntryRefusedError')
  })

  it('control: the same empty store WITHOUT the marker is a fresh SQLite install, so the marker is what refuses', async () => {
    const { conn } = await load()
    conn.initDatabase()
    try {
      expect(existsSync(join(storeDir, 'claudeclaw.db'))).toBe(true)
    } finally {
      conn.getDb().close()
    }
  })
})
