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
import { existsSync, rmdirSync, symlinkSync } from 'node:fs'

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

/**
 * A WAL-mode install as raw bytes: the header with the file format bytes 18 and 19 set to 2 (WAL), one page of 4096 bytes,
 * and a row's text in the page. An open of such a file in WAL mode would create the -wal and -shm files beside it.
 */
function writeWalInstall(): void {
  const header = Buffer.alloc(100)
  Buffer.from('SQLite format 3\0', 'utf8').copy(header, 0)
  header.writeUInt16BE(4096, 16)
  header[18] = 2
  header[19] = 2
  writeFileSync(dbFile(), Buffer.concat([header, Buffer.from('\0row-a\0t\0', 'utf8')]))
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
    expect(err!.message).toContain('the copy tool is in the build tagged last-sqlite-build')
    expect(err!.message).toContain('To stay on SQLite, stay on the build tagged last-sqlite-build')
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

  it('row 3 on a WAL-mode file with data: refused, byte-identical, and neither -wal nor -shm appears (an open would create them)', async () => {
    writeWalInstall()
    const before = { sum: sha(dbFile()), files: listing() }
    expect(before.files.filter((f) => f.endsWith('-wal') || f.endsWith('-shm'))).toEqual([])
    const { db } = await load()
    await expect(db.initDatabaseAsync()).rejects.toMatchObject({ name: 'PgOnlyRefusedError', reason: 'sqlite-install' })
    expect(sha(dbFile())).toBe(before.sum)
    expect(listing()).toEqual(before.files)
    // the row bytes are still there, and nothing was migrated (no schema_version table name appeared in the file)
    const bytes = readFileSync(dbFile())
    expect(bytes.includes(Buffer.from('row-a', 'utf8'))).toBe(true)
    expect(bytes.includes(Buffer.from('schema_version', 'utf8'))).toBe(false)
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
    // named store: exempt (a throw-away store of the caller's own; no database is opened)
    expect(() => url.assertPgOnlyCliEntry('agent-tokens')).not.toThrow()
    // the variable unset: the install's own store, never exempt
    vi.stubEnv('MARVEEN_STORE_DIR', '')
    expect(() => url.assertPgOnlyCliEntry('agent-tokens')).toThrow(/PostgreSQL-only|PostgreSQL install marker/)
  })

  it('the exemption is by realpath: the install\'s own store is never exempt, however the variable names it', async () => {
    // the install's store (PROJECT_ROOT/store), named directly, and through a symlink: both refuse (lstat only, nothing is opened)
    const installStore = join(ROOT, 'store')
    // A clean checkout has no store/ until another test happens to write into it, and the cell needs the directory to link to and
    // to compare device and inode with: it creates it when it is missing and removes it afterwards only if it made it and it is
    // still empty (rmdir never removes a directory with anything in it).
    const madeStore = !existsSync(installStore)
    if (madeStore) mkdirSync(installStore)
    try {
      vi.stubEnv('MARVEEN_STORE_DIR', installStore)
      let mod = await load()
      expect(() => mod.url.assertPgOnlyCliEntry('agent-tokens')).toThrow(/PostgreSQL-only|PostgreSQL install marker/)
      const link = join(root, 'store-link')
      symlinkSync(installStore, link)
      vi.stubEnv('MARVEEN_STORE_DIR', link)
      mod = await load()
      expect(() => mod.url.assertPgOnlyCliEntry('agent-tokens')).toThrow(/PostgreSQL-only|PostgreSQL install marker/)
      // a trailing slash is the same directory too
      vi.stubEnv('MARVEEN_STORE_DIR', `${installStore}/`)
      mod = await load()
      expect(() => mod.url.assertPgOnlyCliEntry('agent-tokens')).toThrow(/PostgreSQL-only|PostgreSQL install marker/)
      // a case-folded spelling is the same directory on a case-insensitive file system (macOS default), where realpathSync keeps the
      // spelling it was given: the comparison is by device+inode, not by string. Only where the file system folds case.
      const upper = join(ROOT, 'STORE')
      if (existsSync(upper) && statSync(upper).ino === statSync(installStore).ino) {
        vi.stubEnv('MARVEEN_STORE_DIR', upper)
        mod = await load()
        expect(() => mod.url.assertPgOnlyCliEntry('agent-tokens')).toThrow(/PostgreSQL-only|PostgreSQL install marker/)
      }
      // a store of its own (a scratch directory, or one that does not exist yet) stays exempt
      vi.stubEnv('MARVEEN_STORE_DIR', join(root, 'does-not-exist-yet'))
      mod = await load()
      expect(() => mod.url.assertPgOnlyCliEntry('agent-tokens')).not.toThrow()
    } finally {
      if (madeStore) {
        try {
          rmdirSync(installStore)
        } catch (err) {
          // another test wrote into it meanwhile: it is theirs now, leave it. Anything else is a real error.
          if ((err as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw err
        }
      }
    }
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

describe('the operator CLIs refuse before their body (and so config.ts) is imported', () => {
  const WRAPPERS: Array<[string, string, string]> = [
    ['scripts/agent-tokens.ts', "exitUnlessPgOnlyCliEntryAllowed('agent-tokens')", "import('../src/agent-tokens/cli.js')"],
    ['scripts/dashboard-user.ts', "exitUnlessPgOnlyCliEntryAllowed('dashboard-user')", "import('../src/dashboard-user/cli.js')"],
    ['scripts/regen-skills.ts', "exitUnlessPgOnlyCliEntryAllowed('regen-skills')", "import('../src/regen-skills/cli.js')"],
    ['scripts/budget-alert-check.ts', "exitUnlessPgOnlyCliEntryAllowed('budget-alert-check')", "import('../src/costops/budget-alert-job.js')"],
  ]

  it.each(WRAPPERS)('%s calls the guard before the dynamic import of its body, and has no static import of the body', (file, guard, body) => {
    const src = readFileSync(join(ROOT, file), 'utf-8')
    const g = src.indexOf(guard)
    const b = src.indexOf(body)
    expect(g, `${file} guard`).toBeGreaterThan(-1)
    expect(b, `${file} body import`).toBeGreaterThan(-1)
    expect(g).toBeLessThan(b)
    // a static import is hoisted above any guard: the body must come in through await import() only
    expect(src).not.toMatch(/^import .*(agent-tokens|dashboard-user|regen-skills|budget-alert-job)\/?c?l?i?\.js'/m)
  })

  it('a real CLI run on the install\'s own store, with no URL, exits 78 with the refusal on stderr (agent-tokens list)', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDECLAW_ENV_DIR: envDir, SECRET_MOUNT_DIR: secretDir, MARVEEN_PG_CONFIGURED: '' }
    delete env['MARVEEN_PG_URL']
    delete env['MARVEEN_STORE_DIR']
    const r = spawnSync(TSX, ['scripts/agent-tokens.ts', 'list'], { cwd: ROOT, encoding: 'utf-8', env, timeout: 60_000 })
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(78)
    expect(r.stderr).toMatch(/PostgreSQL-only|PostgreSQL install marker/)
    expect(r.stdout).toBe('')
  })

  it('the same run with MARVEEN_STORE_DIR pointing at the install\'s own store is refused too (no exemption by naming it)', () => {
    const env: NodeJS.ProcessEnv = { ...process.env, CLAUDECLAW_ENV_DIR: envDir, SECRET_MOUNT_DIR: secretDir, MARVEEN_PG_CONFIGURED: '', MARVEEN_STORE_DIR: join(ROOT, 'store') }
    delete env['MARVEEN_PG_URL']
    const r = spawnSync(TSX, ['scripts/agent-tokens.ts', 'list'], { cwd: ROOT, encoding: 'utf-8', env, timeout: 60_000 })
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(78)
  })
})
