// install-seed-tenant and materialize-skills are SQLite-install tools. On a PostgreSQL install (MARVEEN_PG_URL set) they refuse
// with one stderr line and exit 1, BEFORE the database module is imported and before any connection is made:
//   - install-seed-tenant sets tenants.main_agent_id, which drives sender routing, the tenant channel bindings and the starter
//     pack (an authorization input): a PostgreSQL form would hand every agent session a way to re-point a tenant's main agent;
//   - materialize-skills inserts skills as the tenant `fleet`, visible to the whole fleet, from files an agent session can
//     write.
// The proof that nothing was opened: the URL names a port nobody listens on, so a connection attempt (or the raw import error
// the SQLite entry guard used to throw at the operator) would show on stderr or change the exit code. On SQLite both tools run
// as before. The cells through scripts/with-config.ts on a reachable PostgreSQL are in src/__tests__/pg/seed-tools-pg-refusal.pg.test.ts.
//
// Neutral fixtures only (agent-x). The store and the home are throwaway directories.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

const ROOT = join(__dirname, '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const NOBODY_LISTENS = 'postgres://marveen_app@127.0.0.1:1/marveen'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'seed-tools-'))
  mkdirSync(join(dir, 'home'), { recursive: true })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function tool(script: string, args: string[], pgUrl?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(dir, 'home'), MARVEEN_STORE_DIR: join(dir, 'store'), CLAUDECLAW_ENV_DIR: dir }
  delete env['MARVEEN_PG_URL']
  delete env['MARVEEN_PG_CONFIGURED']
  if (pgUrl !== undefined) env['MARVEEN_PG_URL'] = pgUrl
  return spawnSync(TSX, [`scripts/${script}.ts`, ...args], { cwd: ROOT, encoding: 'utf-8', env, timeout: 120_000 })
}

describe('on a PostgreSQL install both tools refuse, and open nothing', () => {
  it('install-seed-tenant: one line naming the dashboard, exit 1, nothing on stdout, no connection attempt', () => {
    const r = tool('install-seed-tenant', ['--main-agent-id', 'agent-x'], NOBODY_LISTENS)
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toBe("install-seed-tenant: not for a PostgreSQL install: the tenant's main agent is set in the dashboard (admin tenants)\n")
    expect(r.stdout).toBe('')
  }, 150_000)

  it('materialize-skills: one line, exit 1, nothing on stdout, no connection attempt', () => {
    const r = tool('materialize-skills', [], NOBODY_LISTENS)
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toBe('materialize-skills: not for a PostgreSQL install: the skills are in the database\n')
    expect(r.stdout).toBe('')
  }, 150_000)

  it('a missing argument is still the usage error (exit 2), also on PostgreSQL: the refusal does not replace the argument check', () => {
    const r = tool('install-seed-tenant', [], NOBODY_LISTENS)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('Usage: install-seed-tenant')
  }, 150_000)

  it('an empty MARVEEN_PG_URL is no PostgreSQL install: the tool runs as on SQLite', () => {
    const r = tool('install-seed-tenant', ['--main-agent-id', 'agent-x'], '   ')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('install-seed-tenant: default tenant main_agent_id=agent-x\n')
  }, 150_000)
})

describe('on SQLite both tools are unchanged', () => {
  it('install-seed-tenant sets the main agent and the display name of the default tenant', () => {
    const r = tool('install-seed-tenant', ['--main-agent-id', 'agent-x', '--display-name', 'Tenant X'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('install-seed-tenant: default tenant main_agent_id=agent-x display_name="Tenant X"\n')
    const d = new Database(join(dir, 'store', 'claudeclaw.db'), { readonly: true })
    try {
      expect(d.prepare("SELECT main_agent_id, display_name FROM tenants WHERE id = 'default'").get()).toEqual({ main_agent_id: 'agent-x', display_name: 'Tenant X' })
    } finally {
      d.close()
    }
  }, 150_000)

  it('install-seed-tenant without its argument is the usage error', () => {
    const r = tool('install-seed-tenant', [])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('Usage: install-seed-tenant --main-agent-id <id>')
  }, 150_000)

  it('materialize-skills --dry-run lists what it would seed and exits 0, with no database opened', () => {
    const r = tool('materialize-skills', ['--dry-run'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/^Found \d+ file-based skill\(s\)\.\n\[dry-run\] Would seed \(INSERT OR IGNORE\):\n/)
  }, 150_000)

  it('materialize-skills --dry-run still works when MARVEEN_PG_URL is set (a filesystem scan: it is not refused)', () => {
    // direct run on PostgreSQL needs the config snapshot (the runner loads it); the refusal must not be what stops a dry run
    const r = tool('materialize-skills', ['--dry-run'], NOBODY_LISTENS)
    expect(r.stderr).not.toContain('not for a PostgreSQL install')
  }, 150_000)

  it('materialize-skills (a real run) seeds an empty throw-away store and exits 0', () => {
    const r = tool('materialize-skills', [])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/\nDone: \d+ newly inserted, \d+ already existed \(preserved\)\.\n/)
    expect(r.stdout).toMatch(/DB now has \d+ skill rows\.\n$/)
  }, 150_000)
})
