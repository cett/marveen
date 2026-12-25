// The skill regeneration CLI on PostgreSQL as the APPLICATION role (scripts/regen-skills.ts -> src/regen-skills/cli.ts): the
// post-restore step of the recovery runbook ("After a restore"), which could not be run on PostgreSQL before.
//
// The CLI runs the whole command inside the system job `regen-skills-cli`. `skills` is row-level-security class "tenant or
// privileged", so a run without that context sees the global skills only, not the tenants' skills. The regen functions open
// their own `skill-regen` system context for the write and for the gap checks, but `countSkills()` does not: without the job
// the summary would say "1 row(s)" and the info line "skills seen 1" after a restore that has all its tenants' skills, a
// false all-clear (a restore check that counts too few rows looks like a small database, not like a failure). The "blind" cell shows
// that outcome with the job removed (the same count outside the job), the CLI cells show the same data counted correctly
// and the inner `skill-regen` context nested inside the job (the tenants' copies are written).
//
// Also pinned: the exit codes (0 ok, 1 gaps / write errors / kill-switch / a failed boot) with the pool ended on each path,
// that the kill-switch refuses before anything is opened, that the boot never migrates, the info line (backend, flags, rows
// seen, no id and no name), and that no connection URL reaches a stream.
//
// Neutral fixtures only (alpha-skill, tenant-a, agent-a ...). The home, the project and the agents are throwaway directories.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgTestDb, PG_TEST_APP_ROLE, type PgTestDb } from '../helpers/pg-test-db.js'

const state = vi.hoisted(() => ({ root: '', killSwitch: true }))
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => join(state.root, 'home') }))
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  get PROJECT_ROOT() { return join(state.root, 'project') },
  MAIN_AGENT_ID: 'main-agent',
  TENANT_SKILL_FILES: 'single',
  get SKILL_SQL_REGEN() { return state.killSwitch },
}))
vi.mock('../../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../web/agent-config.js')>()),
  get AGENTS_BASE_DIR() { return join(state.root, 'project', 'agents') },
  listAgentNames: () => ['agent-a', 'agent-b'],
}))
vi.mock('../../db-migrations-pg.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../db-migrations-pg.js')>()
  return { ...real, applyPgMigrations: vi.fn(real.applyPgMigrations) }
})

import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { resetPgCredentialCaptureForTests } from '../../db/pg/url.js'
import { runRegenSkillsCli, type CliIo } from '../../regen-skills/cli.js'
import { countSkills } from '../../db.js'
import { applyPgMigrations } from '../../db-migrations-pg.js'
import { logger } from '../../logger.js'

const ALPHA = 'global/alpha-skill'
const BODY = '---\nname: alpha-skill\ndescription: d\n---\nbody of alpha\n'
const alphaMd = () => join(state.root, 'home', '.claude', 'skills', 'alpha-skill', 'SKILL.md')
const alphaCompanion = () => join(state.root, 'home', '.claude', 'skills', 'alpha-skill', 'scripts', 'run.sh')
const tenantMd = (agent: string, id: string) => join(state.root, 'project', 'agents', agent, '.claude', 'skills', id, 'SKILL.md')

const made: PgTestDb[] = []

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'regen-skills-pg-'))
  state.killSwitch = true
  mkdirSync(join(state.root, 'home'), { recursive: true })
  for (const a of ['agent-a', 'agent-b']) mkdirSync(join(state.root, 'project', 'agents', a), { recursive: true })
  vi.stubEnv('CLAUDECLAW_ENV_DIR', state.root)
})
afterAll(async () => {
  for (const d of made) await d.close()
})
afterEach(async () => {
  await closePgBackend()
  vi.unstubAllEnvs()
  resetPgCredentialCaptureForTests()
  vi.clearAllMocks()
  vi.restoreAllMocks()
  rmSync(state.root, { recursive: true, force: true })
})

/** A database with the application URL in the environment (what the CLI boots on), holding the restored skills: one fleet skill
 *  with a companion file, and one skill of each of two tenants, each served by one agent. Written by the owner of the test
 *  server (the superuser pool bypasses row-level security): the cells test the CLI. */
async function freshDb(): Promise<PgTestDb> {
  const db = await createPgTestDb()
  made.push(db)
  vi.stubEnv('MARVEEN_PG_URL', db.appUrl)
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a', 'Tenant A', 1), ('tenant-b', 'Tenant B', 1) ON CONFLICT DO NOTHING")
  await db.pool.query(
    `INSERT INTO skills (id, name, content, tenant_id, is_global) VALUES
       ($1, 'alpha-skill', $2, 'fleet', 1),
       ('tenant-a-skill', 'tenant-a-skill', E'---\\nname: tenant-a-skill\\ndescription: d\\n---\\nbody a\\n', 'tenant-a', 0),
       ('tenant-b-skill', 'tenant-b-skill', E'---\\nname: tenant-b-skill\\ndescription: d\\n---\\nbody b\\n', 'tenant-b', 0)`,
    [ALPHA, BODY],
  )
  await db.pool.query("INSERT INTO skill_files (skill_id, rel_path, content, mode) VALUES ($1, 'scripts/run.sh', $2, 493)", [ALPHA, Buffer.from('echo alpha\n')])
  await db.pool.query("INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ('tenant-a', 'agent-a', 1), ('tenant-b', 'agent-b', 1)")
  return db
}

function capture() {
  const out: string[] = []
  const err: string[] = []
  const io: CliIo = { stdout: (t) => { out.push(t) }, stderr: (t) => { err.push(t) } }
  return { io, stdout: () => out.join(''), stderr: () => err.join('') }
}
async function run(...argv: string[]) {
  const c = capture()
  const code = await runRegenSkillsCli(argv, c.io)
  return { code, stdout: c.stdout(), stderr: c.stderr() }
}

/** The number of connections the application role holds, polled until it settles (the pool ends asynchronously). */
async function appConnections(db: PgTestDb): Promise<number> {
  let n = -1
  for (let i = 0; i < 40; i++) {
    // scoped to this test's own database: pg_stat_activity is cluster-wide and other PG files of the run hold connections too
    n = Number((await db.pool.query('SELECT COUNT(*) AS n FROM pg_stat_activity WHERE usename = $1 AND datname = current_database() AND pid <> pg_backend_pid()', [PG_TEST_APP_ROLE])).rows[0].n)
    if (n === 0) return 0
    await new Promise((r) => setTimeout(r, 50))
  }
  return n
}

describe('the blind run, and the run that sees the rows', () => {
  it('construction: the oracle holds 3 skills, and the application role OUTSIDE any context counts only the global one', async () => {
    const db = await freshDb()
    expect(Number((await db.pool.query('SELECT COUNT(*) AS n FROM skills')).rows[0].n)).toBe(3)
    await bootPgBackend({ migrateUrl: '' })
    // the red side: the same count without the job is blind (row-level security gives the empty context the global skill
    // only, not the skills of the tenants: 1 of 3)
    expect(await countSkills()).toBe(1)
  }, 120_000)

  it('the CLI counts the rows of every tenant (the job) and says so on the stdout line and on the info line', async () => {
    await freshDb()
    const info = vi.spyOn(logger, 'info')
    const r = await run('--check')
    expect(r.code).toBe(1) // the files are missing: a restore state
    const call = info.mock.calls.find((c) => c[1] === 'regen-skills: run')
    expect(call?.[0]).toEqual({ backend: 'pg', dryRun: false, force: false, check: true, skillsSeen: 3 })
  }, 120_000)

  it('--force counts 3 rows (the stdout line of the summary), never the blind 1', async () => {
    await freshDb()
    const r = await run('--force')
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('SQL skills table: 3 row(s) total.\n')
    expect(r.stdout).not.toContain('SQL skills table: 1 row(s)')
  }, 120_000)
})

describe('regen-skills on PostgreSQL with the application role', () => {
  it('--check lists the missing skill, companion file and both tenants\' copies on stderr and exits 1; nothing is written', async () => {
    const db = await freshDb()
    const r = await run('--check')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`  SKILL.md missing: ${ALPHA}\n`)
    expect(r.stderr).toContain(`  companion file missing: ${ALPHA}:scripts/run.sh\n`)
    // the items of other tenants are COUNTED, never named: no skill id, no agent, no tenant name on the owner's terminal
    expect(r.stderr).toContain('  2 item(s) of other tenants (not listed)\n')
    for (const secret of ['tenant-a', 'tenant-b', 'agent-a', 'agent-b']) expect(r.stderr, secret).not.toContain(secret)
    expect(r.stdout).not.toMatch(/tenant-[ab]|agent-[ab]/)
    expect(r.stdout).toBe('\n4 item(s) in the DB are missing on disk. Run without --check (add --force if SKILL_SQL_REGEN=0).\n')
    expect(existsSync(alphaMd())).toBe(false)
    expect(await appConnections(db)).toBe(0) // the pool is ended on the exit-1 path too
  }, 120_000)

  it('the default tenant\'s items are named (its id is the owner\'s own), the other tenants\' are only counted: one rule', async () => {
    const db = await freshDb()
    await db.pool.query("INSERT INTO skills (id, name, content, tenant_id, is_global) VALUES ('default-skill', 'default-skill', 'x', 'default', 0)")
    await db.pool.query("INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES ('default', 'agent-c', 1)")
    mkdirSync(join(state.root, 'project', 'agents', 'agent-c'), { recursive: true })
    const r = await run('--check')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`  SKILL.md missing: ${ALPHA}\n`) // global
    expect(r.stderr).toContain('  tenant copy missing: default-skill@agent-c\n') // default tenant
    expect(r.stderr).toContain('  2 item(s) of other tenants (not listed)\n')
    expect(r.stderr).not.toMatch(/tenant-[ab]|agent-[ab]/)
    expect(r.stdout).toContain('5 item(s) in the DB are missing on disk') // the total counts every item
  }, 120_000)

  it('--force writes the files of both tenants and the fleet skill (the inner skill-regen context nests in the job); a second --check exits 0', async () => {
    const db = await freshDb()
    state.killSwitch = false
    const r = await run('--force')
    expect(r.code, r.stderr).toBe(0)
    expect(readFileSync(alphaMd(), 'utf-8')).toContain('body of alpha')
    expect(readFileSync(alphaCompanion(), 'utf-8')).toBe('echo alpha\n')
    expect(readFileSync(tenantMd('agent-a', 'tenant-a-skill'), 'utf-8')).toContain('body a')
    expect(readFileSync(tenantMd('agent-b', 'tenant-b-skill'), 'utf-8')).toContain('body b')
    expect(r.stdout).toBe(
      'SQL skills table: 3 row(s) total.\n' +
      'Running regen (force=true, kill-switch=false)...\n' +
      '\nResult: enabled=true, written=4, skipped=0, errors=0\n' +
      '\nAll skills, companion files and tenant copies verified present on disk.\n' +
      'Restart the running agents so their sessions load the regenerated skills (see the operations guide, "After a restore").\n',
    )
    expect(await appConnections(db)).toBe(0)

    const again = await run('--check')
    expect(again.code).toBe(0)
    expect(again.stdout).toBe('All skills, companion files and tenant copies in the DB are present on disk.\n')
  }, 120_000)

  it('the plain run with the kill-switch on writes, and a second run skips the content-equal files (written=0, skipped=4)', async () => {
    const db = await freshDb()
    const first = await run()
    expect(first.code, first.stderr).toBe(0)
    expect(first.stdout).toContain('Running regen (force=false, kill-switch=true)...')
    expect(first.stdout).toContain('Result: enabled=true, written=4, skipped=0, errors=0')
    expect(readFileSync(alphaMd(), 'utf-8')).toContain('body of alpha')
    const second = await run()
    expect(second.code, second.stderr).toBe(0)
    expect(second.stdout).toContain('Result: enabled=true, written=0, skipped=4, errors=0')
    expect(await appConnections(db)).toBe(0)
  }, 120_000)

  it('an unknown flag is ignored, as before: --bogus --check is a check (exit 1, the 4 gaps counted)', async () => {
    await freshDb()
    const r = await run('--bogus', '--check')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('4 item(s) in the DB are missing on disk')
  }, 120_000)

  it('--dry-run writes nothing, works with the kill-switch off, and changes no row', async () => {
    const db = await freshDb()
    state.killSwitch = false
    const before = (await db.pool.query('SELECT id, content, updated_at FROM skills ORDER BY id')).rows
    const r = await run('--dry-run')
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toContain('[dry-run] Simulating regen...\n')
    expect(existsSync(alphaMd())).toBe(false)
    expect(existsSync(tenantMd('agent-a', 'tenant-a-skill'))).toBe(false)
    expect((await db.pool.query('SELECT id, content, updated_at FROM skills ORDER BY id')).rows).toEqual(before)
  }, 120_000)

  it('the kill-switch off without a flag exits 1 BEFORE the boot: no connection, no migration, nothing on stdout', async () => {
    const db = await freshDb()
    state.killSwitch = false
    const r = await run()
    expect(r.code).toBe(1)
    expect(r.stderr).toBe('SKILL_SQL_REGEN kill-switch is off (SKILL_SQL_REGEN=0). Pass --dry-run for a preview, or --force for a live manual run.\n')
    expect(r.stdout).toBe('')
    expect(await appConnections(db)).toBe(0)
    expect(vi.mocked(applyPgMigrations)).not.toHaveBeenCalled()
  }, 120_000)

  it('a skill that cannot be written is exit 1 with the old line, and the pool is still ended', async () => {
    const db = await freshDb()
    mkdirSync(join(state.root, 'home', '.claude', 'skills'), { recursive: true })
    writeFileSync(join(state.root, 'home', '.claude', 'skills', 'alpha-skill'), 'in the way') // the skill's directory is a file
    const r = await run('--force')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Some skills failed to write -- check logs above.\n')
    expect(r.stdout).toMatch(/Result: enabled=true, written=\d+, skipped=0, errors=[1-9]/)
    expect(await appConnections(db)).toBe(0)
  }, 120_000)

  it('the boot never migrates (the application role has no DDL and no migrate URL is read)', async () => {
    await freshDb()
    await run('--check')
    await run('--force')
    expect(vi.mocked(applyPgMigrations)).not.toHaveBeenCalled()
  }, 120_000)

  it('even with MARVEEN_PG_MIGRATE_URL set (the owner URL), the run neither migrates nor reads the owner credential, and passes on the application role', async () => {
    const db = await freshDb()
    vi.stubEnv('MARVEEN_PG_MIGRATE_URL', db.ownerUrl)
    // the red side: a boot that does NOT say `migrateUrl: ''` reads the variable and runs the schema step
    await bootPgBackend({})
    expect(vi.mocked(applyPgMigrations)).toHaveBeenCalledTimes(1)
    await closePgBackend()
    vi.mocked(applyPgMigrations).mockClear()

    // the green side: the CLI boots with `migrateUrl: ''`, whatever the environment holds
    const check = await run('--check')
    expect(check.code).toBe(1) // the files are missing: the run itself works (gap listing), it is not a boot failure
    expect(check.stderr).not.toMatch(/^Error: /m)
    state.killSwitch = false
    const force = await run('--force')
    expect(force.code, force.stderr).toBe(0)
    expect(force.stdout).toContain('SQL skills table: 3 row(s) total.\n')
    expect(vi.mocked(applyPgMigrations)).not.toHaveBeenCalled()
    // the owner URL (and its password) reaches no stream
    const password = new URL(db.ownerUrl).password
    for (const text of [check.stdout, check.stderr, force.stdout, force.stderr]) {
      expect(text).not.toContain(db.ownerUrl)
      if (password !== '') expect(text).not.toContain(password)
    }
  }, 120_000)

  it('a MARVEEN_PG_MIGRATE_URL that cannot be reached is never used: --dry-run exits 0, no migration, no connection to it', async () => {
    await freshDb()
    // a host that never resolves (the .invalid TLD is reserved): any attempt to connect with it would fail the boot
    vi.stubEnv('MARVEEN_PG_MIGRATE_URL', 'postgres://owner-role@db.invalid:5432/marveen')
    state.killSwitch = false
    const r = await run('--dry-run')
    expect(r.code, r.stderr).toBe(0)
    expect(r.stderr).not.toContain('db.invalid')
    expect(vi.mocked(applyPgMigrations)).not.toHaveBeenCalled()
  }, 120_000)

  it('a database that cannot be reached is exit 1 with one Error line, never a throw', async () => {
    vi.stubEnv('MARVEEN_PG_URL', 'postgres://marveen_app@127.0.0.1:1/marveen') // nothing listens on port 1
    const r = await run('--check')
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/^Error: /)
    expect(r.stdout).toBe('')
  }, 120_000)

  it('--check exits 1 with ONE line and no id when the companion files cannot be read (it does not say "all present")', async () => {
    const db = await freshDb()
    expect((await run('--force')).code).toBe(0) // everything on disk: a check that cannot look would otherwise read as all clear
    await db.pool.query('ALTER TABLE skill_files RENAME TO skill_files_unreadable')
    try {
      const r = await run('--check')
      expect(r.code).toBe(1)
      expect(r.stderr).toBe('Error: skill file gap check could not be made: the companion files of a skill could not be read\n')
      expect(r.stdout).not.toContain('present on disk')
      for (const secret of ['alpha-skill', 'tenant-a', 'tenant-b', 'agent-a', 'agent-b']) expect(r.stderr, secret).not.toContain(secret)
      expect(await appConnections(db)).toBe(0) // the pool is ended on the exit-1 path too
    } finally {
      await db.pool.query('ALTER TABLE skill_files_unreadable RENAME TO skill_files')
    }
  }, 120_000)

  it('an empty skills table: --check exits 0 (nothing to restore)', async () => {
    const db = await freshDb()
    await db.pool.query('DELETE FROM skill_files')
    await db.pool.query('DELETE FROM skills')
    const r = await run('--check')
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toBe('All skills, companion files and tenant copies in the DB are present on disk.\n')
    expect(await appConnections(db)).toBe(0)
  }, 120_000)

  it('no connection URL and no password reaches a stream or the log', async () => {
    const db = await freshDb()
    const spies = (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map((l) => vi.spyOn(logger, l))
    const out = [await run('--check'), await run('--force'), await run('--check')]
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls))
    const password = new URL(db.appUrl).password
    for (const text of [...out.flatMap((o) => [o.stdout, o.stderr]), logged]) {
      expect(text).not.toContain(db.appUrl)
      if (password !== '') expect(text).not.toContain(password)
    }
  }, 120_000)
})
