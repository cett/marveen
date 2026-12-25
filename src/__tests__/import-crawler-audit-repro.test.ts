// Reproduction probe for a reported bug: "import emlekek" run log empty --
// crawl runs (last_run_at updates) but import_audit_log never gets a row.
// Real DB (full migrations), real filesystem (a throwaway temp dir with one
// text file), real crawlSource() -- no mocking of the db layer or node:fs, so any
// thrown error from writeAuditLog's INSERT surfaces for real instead of being
// swallowed by a mock. Every test starts on a fresh database (useTestDb).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { seedDbx, testDdl, useTestDb } from './helpers/with-test-db.js'

vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { logger } from '../logger.js'
import { crawlSource } from '../web/import-crawler.js'

const { dbx } = useTestDb()

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'import-audit-repro-'))
  writeFileSync(join(tmpDir, 'note.txt'), 'quarterly budget notes for the team', 'utf-8')
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

async function seedLocalSource(id: string): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await seedDbx(dbx).run(`
    INSERT INTO import_sources (id, type, path, interval_hours, enabled, created_at, updated_at, tenant_id)
    VALUES (?, 'local', ?, 4, 1, ?, ?, 'default')
  `, id, tmpDir, now, now)
}

describe('crawlSource -- audit log reproduction', () => {
  it('writes an import_audit_log row on a successful crawl, matching the updated last_run_at', async () => {
    await seedLocalSource('repro-1')
    await crawlSource('repro-1')

    const source = await seedDbx(dbx).get<any>('SELECT last_run_at FROM import_sources WHERE id = ?', 'repro-1')
    expect(source.last_run_at).not.toBeNull()

    const auditRows = await seedDbx(dbx).all<any>('SELECT * FROM import_audit_log WHERE source_id = ?', 'repro-1')
    expect(auditRows).toHaveLength(1)
    expect(auditRows[0].run_at).toBe(source.last_run_at)
    expect(auditRows[0].files_added).toBe(1)
  })

  it('writes an import_audit_log row (with error text) even when the source is unreadable', async () => {
    await seedLocalSource('repro-2')
    // Point the source at a path that doesn't exist -- crawlLocalSource should
    // either throw (caught by crawlSource's outer catch) or return 0 counts;
    // either way, an audit row must exist afterward.
    await seedDbx(dbx).run('UPDATE import_sources SET path = ? WHERE id = ?', join(tmpDir, 'does-not-exist'), 'repro-2')
    await crawlSource('repro-2')

    const auditRows = await seedDbx(dbx).all<any>('SELECT * FROM import_audit_log WHERE source_id = ?', 'repro-2')
    expect(auditRows.length).toBeGreaterThanOrEqual(1)
  })

  it('regression: a broken audit-log INSERT never breaks the crawl or the last_run_at update, and logs loudly instead of vanishing silently', async () => {
    await seedLocalSource('repro-3')
    // Force writeAuditLog's INSERT to fail deterministically, simulating
    // whatever real-world condition made it fail in production without
    // needing to reproduce that exact condition.
    await testDdl(dbx, 'DROP TABLE import_audit_log')

    await expect(crawlSource('repro-3')).resolves.toBeUndefined()

    const source = await seedDbx(dbx).get<any>('SELECT last_run_at FROM import_sources WHERE id = ?', 'repro-3')
    expect(source.last_run_at).not.toBeNull()
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: 'repro-3' }),
      expect.stringContaining('audit log'),
    )
  })
})
