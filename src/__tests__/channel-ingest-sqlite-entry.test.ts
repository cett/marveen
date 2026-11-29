// The coordinator's database boot (channel-coordinator/boot.ts) on an install. This build is PostgreSQL-only: the install's
// SQLite file is never opened by the coordinator (the dashboard reads PostgreSQL, so events written there would be lost).
// Cells: the default path is refused with a PostgreSQL URL set (and nothing is created in the store); a named file (':memory:')
// is still allowed, since it is not an install entry point; with no URL the coordinator BOOT refuses (no file created, an
// existing file untouched).
// The snapshot is set to an empty one so that config.ts can be imported with the URL set (the snapshot step is not the subject).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PG_URL = 'postgres://user:placeholder-password-c3f@db.invalid:5432/marveen'
let scratch = ''

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'coord-ingest-entry-'))
  mkdirSync(join(scratch, 'store'))
  vi.stubEnv('MARVEEN_STORE_DIR', join(scratch, 'store'))
  vi.stubEnv('CLAUDECLAW_ENV_DIR', join(scratch, 'envdir'))
  vi.stubEnv('MARVEEN_PG_URL', '')
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(scratch, { recursive: true, force: true })
})

async function loadConnection(): Promise<typeof import('../db/connection.js')> {
  const snapshot = await import('../config-snapshot.js')
  snapshot.setConfigSnapshot({})
  return import('../db/connection.js')
}

describe('the coordinator process database on an install', () => {
  it('with a PostgreSQL URL, the default SQLite path is refused and no file is created', async () => {
    vi.stubEnv('MARVEEN_PG_URL', PG_URL)
    const connection = await loadConnection()
    expect(() => connection.initProcessDatabase()).toThrow(/initProcessDatabase\(\)/)
    expect(existsSync(join(scratch, 'store', 'claudeclaw.db'))).toBe(false)
  })

  it('with a PostgreSQL URL, a named file is still allowed (it is not an install entry point)', async () => {
    vi.stubEnv('MARVEEN_PG_URL', PG_URL)
    const connection = await loadConnection()
    expect(() => connection.initProcessDatabase(':memory:')).not.toThrow()
    connection.closeDatabase()
  })

  it('with no URL, the coordinator boot REFUSES (PostgreSQL-only build) and no SQLite file is created', async () => {
    await loadConnection()
    const { bootCoordinatorDb } = await import('../channel-coordinator/boot.js')
    await expect(bootCoordinatorDb()).rejects.toMatchObject({ name: 'PgOnlyRefusedError', reason: 'no-url', exitCode: 78 })
    expect(existsSync(join(scratch, 'store', 'claudeclaw.db'))).toBe(false)
  })

  it('with no URL and an unmarked SQLite file, the coordinator boot refuses and does not touch the file (no -wal, no -shm)', async () => {
    writeFileSync(join(scratch, 'store', 'claudeclaw.db'), 'not-a-real-database')
    await loadConnection()
    const { bootCoordinatorDb } = await import('../channel-coordinator/boot.js')
    await expect(bootCoordinatorDb()).rejects.toMatchObject({ name: 'PgOnlyRefusedError', reason: 'sqlite-install' })
    expect(readdirSync(join(scratch, 'store')).sort()).toEqual(['claudeclaw.db'])
    expect(readFileSync(join(scratch, 'store', 'claudeclaw.db'), 'utf-8')).toBe('not-a-real-database')
  })

  it('the synchronous initProcessDatabase() itself stays (tests, the copy tool): it is not the install entry any more', async () => {
    const connection = await loadConnection()
    connection.initProcessDatabase(':memory:')
    connection.closeDatabase()
  })
})
