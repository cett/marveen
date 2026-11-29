// `scripts/regen-skills.ts` on a PostgreSQL install, as child processes: the real script, directly and through
// scripts/with-config.ts, with the application URL in the environment, a throw-away store and a throw-away HOME. The script
// loads the config snapshot first and imports its body after it (config.ts reads the snapshot at import on PostgreSQL); a run
// that exits 0 or 1 by its own logic proves the entry works on PostgreSQL (before, the script booted SQLite only and the
// recovery runbook's post-restore step could not be followed). The in-process cells are in regen-skills-cli.pg.test.ts.
//
// Only the read-only modes run here (--check, --dry-run, the refused kill-switch): a child of the real script resolves the
// project and agents directories from the checkout it runs in, and a live regen would also sweep the generated tenant copies
// of whatever agents directory that checkout has. The writing run is in the in-process file, on throw-away directories.
//
// Also pinned here, because only a separate process can show them: stdout is the result and nothing else (the boot logs stay
// on stderr), no connection URL on any stream, a failed snapshot load is one Error line with exit 1.
//
// Neutral fixtures only. The store and the home are throwaway directories.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const ROOT = join(__dirname, '..', '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

let db: PgTestDb
let storeDir: string
let envDir: string
let homeDir: string

beforeAll(async () => {
  db = await createPgTestDb()
  storeDir = mkdtempSync(join(tmpdir(), 'rs-pg-script-'))
  envDir = mkdtempSync(join(tmpdir(), 'rs-pg-script-env-'))
  homeDir = mkdtempSync(join(tmpdir(), 'rs-pg-script-home-'))
  mkdirSync(join(homeDir, '.claude', 'skills'), { recursive: true })
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a', 'Tenant A', 1), ('tenant-b', 'Tenant B', 1) ON CONFLICT DO NOTHING")
  await db.pool.query(
    `INSERT INTO skills (id, name, content, tenant_id, is_global) VALUES
       ('global/alpha-skill', 'alpha-skill', E'---\\nname: alpha-skill\\ndescription: d\\n---\\nbody\\n', 'fleet', 1),
       ('tenant-a-skill', 'tenant-a-skill', 'x', 'tenant-a', 0),
       ('tenant-b-skill', 'tenant-b-skill', 'y', 'tenant-b', 0)`,
  )
})
afterAll(async () => {
  await db.close()
  for (const d of [storeDir, envDir, homeDir]) rmSync(d, { recursive: true, force: true })
})

/** One run of a real entry; the environment carries the application URL, never the owner URL. */
function cli(entry: string[], args: string[], extraEnv: NodeJS.ProcessEnv = {}, pgUrl: string = db.appUrl) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: homeDir, MARVEEN_STORE_DIR: storeDir, MARVEEN_PG_URL: pgUrl, CLAUDECLAW_ENV_DIR: envDir, SKILL_SQL_REGEN: '1', ...extraEnv,
    }
    delete env['MARVEEN_PG_MIGRATE_URL']
    const p = spawn(TSX, [...entry, ...args], { cwd: ROOT, env })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => { stdout += d })
    p.stderr.on('data', (d) => { stderr += d })
    p.on('close', (status) => resolve({ status, stdout, stderr }))
    p.stdin.end()
  })
}

const DIRECT = ['scripts/regen-skills.ts']
const RUNNER = ['scripts/with-config.ts', 'regen-skills']

describe('scripts/regen-skills.ts on PostgreSQL (the real script, a child process)', () => {
  it.each([['directly', DIRECT], ['through scripts/with-config.ts', RUNNER]])('--check lists the missing fleet skill and exits 1, %s', async (_name, entry) => {
    const r = await cli(entry, ['--check'])
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toContain('  SKILL.md missing: global/alpha-skill\n')
    expect(r.stdout).toBe('\n1 item(s) in the DB are missing on disk. Run without --check (add --force if SKILL_SQL_REGEN=0).\n')
    // the run's info line goes to stderr: the backend, the flags and the rows seen across tenants
    expect(r.stderr).toContain('regen-skills: run')
    expect(r.stderr).toMatch(/skillsSeen.{0,12}3/)
  }, 180_000)

  it.each([['directly', DIRECT], ['through scripts/with-config.ts', RUNNER]])('--dry-run counts the rows of every tenant, writes nothing, exits 0, stdout is the result only, %s', async (_name, entry) => {
    const r = await cli(entry, ['--dry-run'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/^SQL skills table: 3 row\(s\) total\.\n\[dry-run\] Simulating regen\.\.\.\n\nResult: enabled=true, written=\d+, skipped=0, errors=0\n$/)
    expect(r.stdout).not.toMatch(/\{"level"|INFO|PostgreSQL backend/)
  }, 180_000)

  it('the kill-switch off without a flag is exit 1 with the old line and nothing on stdout', async () => {
    const r = await cli(DIRECT, [], { SKILL_SQL_REGEN: '0' })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('SKILL_SQL_REGEN kill-switch is off (SKILL_SQL_REGEN=0). Pass --dry-run for a preview, or --force for a live manual run.')
    expect(r.stdout).toBe('')
  }, 180_000)

  it('no connection URL and no password on any stream', async () => {
    const r = await cli(DIRECT, ['--dry-run'])
    const password = new URL(db.appUrl).password
    for (const s of [r.stdout, r.stderr]) {
      expect(s).not.toContain(db.appUrl)
      if (password !== '') expect(s).not.toContain(password)
    }
  }, 180_000)

  it('a failed config snapshot load is one Error line on stderr and exit 1, with no stack trace', async () => {
    // nothing listens on port 1: the snapshot load fails before the body is imported
    const r = await cli(DIRECT, ['--check'], {}, 'postgres://marveen_app@127.0.0.1:1/marveen')
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/^Error: /m)
    expect(r.stderr).not.toMatch(/^\s+at /m)
  }, 180_000)
})
