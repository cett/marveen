// The retention count of the backup script when BACKUP_KEEP is not in its shell environment: stored, then .env, then 30, and
// a value that is not a positive whole number refuses instead of falling through (a wrong count can prune archives).
// Neutral fixtures only: the counts are plain numbers, the store is a temp file.
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { decideBackupKeep, readStoredRetentionRows, BACKUP_KEEP_DEFAULT } from '../backup-retention.js'

const MARKED = { markerPresent: true }

describe('decideBackupKeep', () => {
  it('the stored value wins over the .env value', () => {
    expect(decideBackupKeep({ ...MARKED, stored: '60', env: '10' })).toEqual({ ok: true, keep: 60, from: 'stored' })
  })

  it('the .env value is the next layer, when nothing is stored', () => {
    expect(decideBackupKeep({ ...MARKED, stored: undefined, env: '180' })).toEqual({ ok: true, keep: 180, from: 'env' })
  })

  it('the default when neither layer has a value: 30, the only fallback', () => {
    expect(BACKUP_KEEP_DEFAULT).toBe(30)
    expect(decideBackupKeep({ ...MARKED, stored: undefined, env: undefined })).toEqual({ ok: true, keep: 30, from: 'default' })
  })

  it('no retention before the one-time purge has run, even with a valid stored value (an old row would be honoured)', () => {
    const d = decideBackupKeep({ markerPresent: false, stored: '60', env: undefined })
    expect(d.ok).toBe(false)
  })

  it('a stored value that is not a valid count refuses: it does NOT fall through to the .env value or to 30', () => {
    for (const bad of ['0', '010', 'abc', '', '1000000000', '-5', '1.5', ' 5']) {
      const d = decideBackupKeep({ ...MARKED, stored: bad, env: '60' })
      expect(d.ok, `stored ${JSON.stringify(bad)}`).toBe(false)
    }
  })

  it('a .env value that is not a valid count refuses too, never the default 30', () => {
    for (const bad of ['0', '010', 'x', '', '2147483648']) {
      const d = decideBackupKeep({ ...MARKED, stored: undefined, env: bad })
      expect(d.ok, `env ${JSON.stringify(bad)}`).toBe(false)
    }
  })

  it('the upper edge: 999999999 is a valid count, 1000000000 is not', () => {
    expect(decideBackupKeep({ ...MARKED, stored: '999999999', env: undefined })).toEqual({ ok: true, keep: 999999999, from: 'stored' })
    expect(decideBackupKeep({ ...MARKED, stored: '1000000000', env: undefined }).ok).toBe(false)
  })
})

describe('readStoredRetentionRows', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  function fixtureDb(rows: [string, string][]): string {
    dir = mkdtempSync(join(tmpdir(), 'backup-retention-'))
    const file = join(dir, 'claudeclaw.db')
    const db = new Database(file)
    db.exec("CREATE TABLE system_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'db')")
    const ins = db.prepare('INSERT INTO system_config (key, value) VALUES (?, ?)')
    for (const [k, v] of rows) ins.run(k, v)
    db.close()
    return file
  }

  it('returns only the requested keys that have a row', () => {
    const file = fixtureDb([['settings_inert_purge_v1', 'marker-a'], ['BACKUP_KEEP', '60'], ['WEB_PORT', '9000']])
    expect(readStoredRetentionRows(file, ['settings_inert_purge_v1', 'BACKUP_KEEP'])).toEqual({
      settings_inert_purge_v1: 'marker-a',
      BACKUP_KEEP: '60',
    })
  })

  it('a missing row is simply absent from the answer', () => {
    const file = fixtureDb([['settings_inert_purge_v1', 'marker-a']])
    expect(readStoredRetentionRows(file, ['settings_inert_purge_v1', 'BACKUP_KEEP'])).toEqual({ settings_inert_purge_v1: 'marker-a' })
  })
})
