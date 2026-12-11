// scripts/regen-skills.ts after its body moved to src/regen-skills/cli.ts, on SQLite (the install the script always ran on).
//
// The post-restore step prints lines and exit codes that the restore runbook and web.ts's hint refer to, so they must be the
// old script's: 0 ok, 1 gaps / write errors / kill-switch off without --dry-run or --force. The cells run the body in this
// process with a throw-away SQLite store, a throw-away HOME and a throw-away project and agents directory (nothing of the
// real install is read or written: a guard cell fails first if the store is not the throw-away one). The PostgreSQL side is
// in src/__tests__/pg/regen-skills-cli.pg.test.ts and the real script as a child process in
// src/__tests__/pg/regen-skills-script.pg.test.ts.
//
// Neutral fixtures only (alpha-skill, tenant-a, agent-a ...).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const h = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const os = require('node:os') as typeof import('node:os')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'regen-skills-cli-sqlite-'))
  // the store of this file: set before any module reads it (paths.ts reads it at import)
  process.env['MARVEEN_STORE_DIR'] = path.join(root, 'store')
  process.env['CLAUDECLAW_ENV_DIR'] = root
  delete process.env['MARVEEN_PG_URL']
  return { root, killSwitch: { on: true } }
})
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => join(h.root, 'home') }))
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  PROJECT_ROOT: join(h.root, 'project'),
  MAIN_AGENT_ID: 'main-agent',
  TENANT_SKILL_FILES: 'single',
  get SKILL_SQL_REGEN() { return h.killSwitch.on },
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  AGENTS_BASE_DIR: join(h.root, 'project', 'agents'),
  listAgentNames: () => ['agent-a', 'agent-b'],
}))

import { runRegenSkillsCli, type CliIo } from '../regen-skills/cli.js'
import { closeDatabase, getDb, initDatabase } from '../db/connection.js'
import { STORE_DIR } from '../paths.js'
import { logger } from '../logger.js'

afterAll(() => { closeDatabase(); rmSync(h.root, { recursive: true, force: true }) })

const ALPHA = 'global/alpha-skill'
const alphaMd = () => join(h.root, 'home', '.claude', 'skills', 'alpha-skill', 'SKILL.md')
const alphaCompanion = () => join(h.root, 'home', '.claude', 'skills', 'alpha-skill', 'scripts', 'run.sh')
const tenantMd = (agent: string, id: string) => join(h.root, 'project', 'agents', agent, '.claude', 'skills', id, 'SKILL.md')
const BODY = '---\nname: alpha-skill\ndescription: d\n---\nbody of alpha\n'

/** An empty database with one fleet skill with a companion file and one skill of each of two tenants, served by one agent each. */
function seed(): void {
  initDatabase()
  const db = getDb()
  for (const t of ['skill_files', 'skill_tenant_access', 'tenant_agent_availability', 'skills']) db.prepare(`DELETE FROM ${t}`).run()
  db.prepare("DELETE FROM tenants WHERE id IN ('tenant-a', 'tenant-b')").run()
  db.prepare("INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a', 'Tenant A', 1), ('tenant-b', 'Tenant B', 1)").run()
  const ins = db.prepare('INSERT INTO skills (id, name, content, tenant_id, is_global) VALUES (?, ?, ?, ?, ?)')
  ins.run(ALPHA, 'alpha-skill', BODY, 'fleet', 1)
  ins.run('tenant-a-skill', 'tenant-a-skill', '---\nname: tenant-a-skill\ndescription: d\n---\nbody a\n', 'tenant-a', 0)
  ins.run('tenant-b-skill', 'tenant-b-skill', '---\nname: tenant-b-skill\ndescription: d\n---\nbody b\n', 'tenant-b', 0)
  db.prepare('INSERT INTO skill_files (skill_id, rel_path, content, mode) VALUES (?, ?, ?, ?)').run(ALPHA, 'scripts/run.sh', Buffer.from('echo alpha\n'), 0o755)
  db.prepare('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, 1), (?, ?, 1)').run('tenant-a', 'agent-a', 'tenant-b', 'agent-b')
}

beforeEach(() => {
  h.killSwitch.on = true
  for (const d of ['home', 'project']) rmSync(join(h.root, d), { recursive: true, force: true })
  for (const a of ['agent-a', 'agent-b']) mkdirSync(join(h.root, 'project', 'agents', a), { recursive: true })
  mkdirSync(join(h.root, 'home'), { recursive: true })
  seed()
})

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

describe('the throw-away fixture (construction)', () => {
  it('the store, the home and the project are the throw-away ones, and nothing is on disk before a run', () => {
    expect(STORE_DIR.startsWith(tmpdir()) || STORE_DIR.startsWith('/private' + tmpdir())).toBe(true)
    expect(STORE_DIR).toBe(join(h.root, 'store'))
    expect(existsSync(alphaMd())).toBe(false)
    expect(existsSync(tenantMd('agent-a', 'tenant-a-skill'))).toBe(false)
  })
})

describe('regen-skills on SQLite: the old script\'s lines and exit codes', () => {
  it('--check lists every gap on stderr, prints the count line on stdout and exits 1; after a regen it exits 0', async () => {
    const r = await run('--check')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(`  SKILL.md missing: ${ALPHA}\n`)
    expect(r.stderr).toContain(`  companion file missing: ${ALPHA}:scripts/run.sh\n`)
    // one rule on every backend: the items of tenants other than the default one are counted, not named
    expect(r.stderr).toContain('  2 item(s) of other tenants (not listed)\n')
    for (const secret of ['tenant-a', 'tenant-b', 'agent-a', 'agent-b']) expect(r.stderr, secret).not.toContain(secret)
    expect(r.stdout).toBe('\n4 item(s) in the DB are missing on disk. Run without --check (add --force if SKILL_SQL_REGEN=0).\n')
    expect(existsSync(alphaMd())).toBe(false) // --check writes nothing

    expect((await run('--force')).code).toBe(0)
    const again = await run('--check')
    expect(again.code).toBe(0)
    expect(again.stdout).toBe('All skills, companion files and tenant copies in the DB are present on disk.\n')
    expect(again.stderr).toBe('')
  }, 60_000)

  it('--force writes the fleet skill, its companion file and both tenants\' copies, with the old summary lines', async () => {
    h.killSwitch.on = false
    const r = await run('--force')
    expect(r.code, r.stderr).toBe(0)
    expect(existsSync(alphaMd())).toBe(true)
    expect(readFileSync(alphaCompanion(), 'utf-8')).toBe('echo alpha\n')
    expect(existsSync(tenantMd('agent-a', 'tenant-a-skill'))).toBe(true)
    expect(existsSync(tenantMd('agent-b', 'tenant-b-skill'))).toBe(true)
    expect(r.stdout).toBe(
      'SQL skills table: 3 row(s) total.\n' +
      'Running regen (force=true, kill-switch=false)...\n' +
      '\nResult: enabled=true, written=4, skipped=0, errors=0\n' +
      '\nAll skills, companion files and tenant copies verified present on disk.\n' +
      'Restart the running agents so their sessions load the regenerated skills (see the operations guide, "After a restore").\n',
    )
  }, 60_000)

  it('the plain run with the kill-switch on writes and a second run skips content-equal files', async () => {
    const first = await run()
    expect(first.code, first.stderr).toBe(0)
    expect(first.stdout).toContain('Running regen (force=false, kill-switch=true)...')
    const second = await run()
    expect(second.code).toBe(0)
    expect(second.stdout).toContain('Result: enabled=true, written=0, skipped=4, errors=0')
  }, 60_000)

  it('the kill-switch off without --dry-run or --force exits 1 with the old line, prints nothing on stdout and opens no database', async () => {
    h.killSwitch.on = false
    closeDatabase()
    rmSync(join(STORE_DIR, 'claudeclaw.db'), { force: true })
    const r = await run()
    expect(r.code).toBe(1)
    expect(r.stderr).toBe('SKILL_SQL_REGEN kill-switch is off (SKILL_SQL_REGEN=0). Pass --dry-run for a preview, or --force for a live manual run.\n')
    expect(r.stdout).toBe('')
    expect(existsSync(join(STORE_DIR, 'claudeclaw.db'))).toBe(false) // refused before the boot
    expect(existsSync(alphaMd())).toBe(false)
  }, 60_000)

  it('--dry-run writes nothing and works with the kill-switch off', async () => {
    h.killSwitch.on = false
    const r = await run('--dry-run')
    expect(r.code, r.stderr).toBe(0)
    expect(r.stdout).toBe('SQL skills table: 3 row(s) total.\n[dry-run] Simulating regen...\n\nResult: enabled=true, written=4, skipped=0, errors=0\n')
    expect(existsSync(alphaMd())).toBe(false)
    expect(existsSync(tenantMd('agent-a', 'tenant-a-skill'))).toBe(false)
  }, 60_000)

  it('an unknown flag is ignored, as before: --bogus --check is a check', async () => {
    const r = await run('--bogus', '--check')
    expect(r.code).toBe(1)
    expect(r.stdout).toContain('4 item(s) in the DB are missing on disk')
  }, 60_000)

  it('a skill that cannot be written is a failed run: exit 1 and the old error line', async () => {
    // the directory of the skill is a file: the write fails
    mkdirSync(join(h.root, 'home', '.claude', 'skills'), { recursive: true })
    writeFileSync(join(h.root, 'home', '.claude', 'skills', 'alpha-skill'), 'in the way')
    const r = await run('--force')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('Some skills failed to write -- check logs above.\n')
    expect(r.stdout).toMatch(/Result: enabled=true, written=\d+, skipped=0, errors=[1-9]/)
  }, 60_000)

  it('the info line carries the backend, the flags and the rows seen, and nothing else', async () => {
    const info = vi.spyOn(logger, 'info')
    try {
      await run('--check')
      const call = info.mock.calls.find((c) => c[1] === 'regen-skills: run')
      expect(call?.[0]).toEqual({ backend: 'sqlite', dryRun: false, force: false, check: true, skillsSeen: 3 })
    } finally {
      info.mockRestore()
    }
  }, 60_000)

  it('--check exits 1 with ONE line and no id when the companion files cannot be read (it does not say "all present")', async () => {
    expect((await run('--force')).code).toBe(0) // everything on disk: a check that cannot look would otherwise read as all clear
    getDb().prepare('ALTER TABLE skill_files RENAME TO skill_files_unreadable').run()
    try {
      const r = await run('--check')
      expect(r.code).toBe(1)
      expect(r.stderr).toBe('Error: skill file gap check could not be made: the companion files of a skill could not be read\n')
      expect(r.stdout).not.toContain('present on disk')
      for (const secret of ['alpha-skill', 'tenant-a', 'tenant-b', 'agent-a', 'agent-b']) expect(r.stderr, secret).not.toContain(secret)
    } finally {
      getDb().prepare('ALTER TABLE skill_files_unreadable RENAME TO skill_files').run()
    }
  }, 60_000)

  it('an empty skills table: --check exits 0 (nothing to restore)', async () => {
    getDb().prepare('DELETE FROM skill_files').run()
    getDb().prepare('DELETE FROM skills').run()
    const r = await run('--check')
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('All skills, companion files and tenant copies in the DB are present on disk.\n')
  }, 60_000)
})
