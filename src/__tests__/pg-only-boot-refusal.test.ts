// The PostgreSQL-only boot rule: with no PostgreSQL URL the install entry points REFUSE, whatever the store holds, and the
// refusal changes nothing on disk. One cell per row of the boot table (docs/pg-provisioning.md, "Upgrading an install"):
//
//   URL resolvable                          -> proceeds (the PostgreSQL boot)
//   no URL, store/.pg-installed present     -> refuses (the guard's own wording)
//   no URL, store/claudeclaw.db, no marker  -> refuses with the migration message; the file is untouched
//   no URL, no file                         -> refuses ("not set"); no file is created
//
// "Untouched" is asserted three ways: the checksum of the file is the same, the directory listing is the same (no -wal, no
// -shm, no new file), and the message carries the path, the size and the date but never a byte of the content.
// The process cells run the REAL entry files as child processes, so the refusal is proven before config.ts is evaluated.
//
// Privacy: neutral fixtures only (host-a, user-a, secret-a, db-a).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const URL_A = 'postgresql://user-a:secret-a@host-a:5432/db-a'
/** A sentinel inside the fake SQLite file: it must never appear in any output of the refusal. */
const CONTENT_SENTINEL = 'sentinel-content-must-not-leak-9f3a'

let root: string
let envDir: string
let secretDir: string
let storeDir: string

const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const listing = () => readdirSync(storeDir).sort()
const dbFile = () => join(storeDir, 'claudeclaw.db')

/** An unmarked SQLite install as the previous builds left it: a file in the store, nothing else. */
function writeSqliteInstall(): void {
  writeFileSync(dbFile(), `SQLite format 3\0${CONTENT_SENTINEL}`)
}

async function load() {
  vi.resetModules()
  ;(await import('../config-snapshot.js')).setConfigSnapshot({})
  const url = await import('../db/pg/url.js')
  const db = await import('../db.js')
  return { url, db }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pg-only-boot-'))
  envDir = join(root, 'env')
  secretDir = join(root, 'secrets')
  storeDir = join(root, 'store')
  for (const d of [envDir, secretDir, storeDir]) mkdirSync(d)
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

describe('initDatabaseAsync: the four-row boot table', () => {
  it('row 3: no URL and an unmarked SQLite file refuses with the migration message and leaves the file byte-identical', async () => {
    writeSqliteInstall()
    const before = { sum: sha(dbFile()), files: listing(), mtime: statSync(dbFile()).mtimeMs, size: statSync(dbFile()).size }
    const { db } = await load()

    const err = await db.initDatabaseAsync().then(() => undefined, (e: unknown) => e as Error & { reason?: string; exitCode?: number })
    expect(err, 'the boot must refuse').toBeDefined()
    expect(err!.name).toBe('PgOnlyRefusedError')
    expect(err!.reason).toBe('sqlite-install')
    expect(err!.exitCode).toBe(78)
    // the facts: path, size, date; the way forward; the last SQLite build; and that nothing changed
    expect(err!.message).toContain(dbFile())
    expect(err!.message).toContain(`${before.size} bytes`)
    expect(err!.message).toMatch(/modified \d{4}-\d{2}-\d{2}T/)
    expect(err!.message).toContain('docs/pg-provisioning.md')
    expect(err!.message).toContain('docs/pg-copy.md')
    expect(err!.message).toContain('last-sqlite-build')
    expect(err!.message).toContain('Nothing was changed')
    // never the content, never the URL value
    expect(err!.message).not.toContain(CONTENT_SENTINEL)
    expect(err!.message).not.toContain('secret-a')
    // data-loss rules
    expect(sha(dbFile())).toBe(before.sum)
    expect(statSync(dbFile()).mtimeMs).toBe(before.mtime)
    expect(listing()).toEqual(before.files)
    expect(listing().filter((f) => f.endsWith('-wal') || f.endsWith('-shm'))).toEqual([])
  })

  it('row 4: no URL and no file refuses with "not set" and creates nothing', async () => {
    const { db } = await load()
    const err = await db.initDatabaseAsync().then(() => undefined, (e: unknown) => e as Error & { reason?: string; exitCode?: number })
    expect(err).toBeDefined()
    expect(err!.name).toBe('PgOnlyRefusedError')
    expect(err!.reason).toBe('no-url')
    expect(err!.exitCode).toBe(78)
    expect(err!.message).toContain('MARVEEN_PG_URL is not set')
    expect(err!.message).toContain('No database was created')
    expect(listing()).toEqual([])
  })

  it('row 2: no URL and the PostgreSQL install marker refuses with the marker wording, even with a SQLite file beside it, and changes nothing', async () => {
    writeSqliteInstall()
    writeFileSync(join(storeDir, '.pg-installed'), '')
    const before = { sum: sha(dbFile()), files: listing() }
    const { db } = await load()
    const err = await db.initDatabaseAsync().then(() => undefined, (e: unknown) => e as Error & { exitCode?: number })
    expect(err).toBeDefined()
    expect(err!.name).toBe('SqliteEntryRefusedError')
    expect(err!.message).toContain('PostgreSQL install marker')
    expect(err!.exitCode).toBe(78)
    expect(sha(dbFile())).toBe(before.sum)
    expect(listing()).toEqual(before.files)
  })

  it('a configured-but-unreadable install (the child of a scrubbed process) refuses and creates nothing', async () => {
    vi.stubEnv('MARVEEN_PG_CONFIGURED', '1')
    const { db } = await load()
    await expect(db.initDatabaseAsync()).rejects.toMatchObject({ name: 'SqliteEntryRefusedError', exitCode: 78 })
    expect(listing()).toEqual([])
  })

  it('row 1: a resolvable URL passes the rule (the PostgreSQL boot is what runs next), whichever layer holds it', async () => {
    const { url } = await load()
    vi.stubEnv('MARVEEN_PG_URL', URL_A)
    expect(() => url.assertPgOnlyEntry('test')).not.toThrow()
    vi.stubEnv('MARVEEN_PG_URL', '')
    writeFileSync(join(envDir, '.env'), `MARVEEN_PG_URL=${URL_A}\n`)
    expect(() => url.assertPgOnlyEntry('test')).not.toThrow()
    rmSync(join(envDir, '.env'))
    writeFileSync(join(secretDir, 'MARVEEN_PG_URL'), URL_A)
    expect(() => url.assertPgOnlyEntry('test')).not.toThrow()
  })

  it('a blank or whitespace-only URL counts as absent and refuses', async () => {
    writeFileSync(join(envDir, '.env'), 'MARVEEN_PG_URL=   \n')
    const { url } = await load()
    expect(() => url.assertPgOnlyEntry('test')).toThrow(/PostgreSQL-only/)
  })

  it('a SQLite file that cannot be stat\'ed individually is still reported as present (doubt is "an install is here")', async () => {
    const { url } = await load()
    // a store path under a regular file: lstat fails with ENOTDIR, not ENOENT
    writeFileSync(join(root, 'plain-file'), 'x')
    const facts = url.sqliteInstallFileFacts(join(root, 'plain-file'))
    expect(facts).toBeDefined()
    expect(facts!.sizeBytes).toBeUndefined()
  })
})

describe('the operator CLIs and scripts: the same rule, one named exemption', () => {
  it('without a named store the rule applies; with MARVEEN_STORE_DIR named (a throw-away store) the CLI may run', async () => {
    const { url } = await load()
    // named store: exempt (this is how the CLI test suites run a verb on SQLite)
    expect(() => url.assertPgOnlyCliEntry('agent-tokens')).not.toThrow()
    // the variable unset: the install's own store, never exempt
    vi.stubEnv('MARVEEN_STORE_DIR', '')
    expect(() => url.assertPgOnlyCliEntry('agent-tokens')).toThrow(/PostgreSQL-only|PostgreSQL install marker/)
  })

  it('a URL makes the rule pass for the CLI too', async () => {
    vi.stubEnv('MARVEEN_STORE_DIR', '')
    vi.stubEnv('MARVEEN_PG_URL', URL_A)
    const { url } = await load()
    expect(() => url.assertPgOnlyCliEntry('agent-tokens')).not.toThrow()
  })
})

describe('refusalExitCode', () => {
  it('is 78 for a deliberate refusal and undefined for any other error (a crash)', async () => {
    const { url } = await load()
    expect(url.refusalExitCode(new url.PgOnlyRefusedError('x', undefined))).toBe(78)
    expect(url.refusalExitCode(new url.SqliteEntryRefusedError('x', 'marker'))).toBe(78)
    expect(url.refusalExitCode(new Error('boom'))).toBeUndefined()
    expect(url.refusalExitCode('78')).toBeUndefined()
    expect(url.refusalExitCode(undefined)).toBeUndefined()
  })
})

/** The real entry file as a child process on a scratch store, no URL anywhere. */
function runEntry(file: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MARVEEN_STORE_DIR: storeDir,
    CLAUDECLAW_ENV_DIR: envDir,
    SECRET_MOUNT_DIR: secretDir,
    MARVEEN_PG_CONFIGURED: '',
  }
  delete env['MARVEEN_PG_URL']
  return spawnSync(TSX, [file], { cwd: ROOT, encoding: 'utf-8', env, timeout: 60_000 })
}

describe.each([
  ['the dashboard process entry (src/index.ts)', 'src/index.ts'],
  ['the channel coordinator entry (src/channel-coordinator.ts)', 'src/channel-coordinator.ts'],
])('%s as a real process', (_name, file) => {
  it('exits 78 on an unmarked SQLite install, prints the migration message, and leaves the store byte-identical', () => {
    writeSqliteInstall()
    const before = { sum: sha(dbFile()), files: listing() }
    const r = runEntry(file)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(78)
    expect(r.stderr).toContain('this build is PostgreSQL-only')
    expect(r.stderr).toContain(dbFile())
    expect(`${r.stdout}${r.stderr}`).not.toContain(CONTENT_SENTINEL)
    expect(sha(dbFile())).toBe(before.sum)
    expect(listing()).toEqual(before.files)
  })

  it('exits 78 on a fresh machine and creates no file in the store', () => {
    const r = runEntry(file)
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(78)
    expect(r.stderr).toContain('MARVEEN_PG_URL is not set')
    expect(listing()).toEqual([])
  })
})
