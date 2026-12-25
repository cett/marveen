// X2/B e1 on PostgreSQL: the agent-session guard of the break-glass CLIs (agent-tokens, dashboard-user). The real script runs
// in a child process against the disposable test cluster (MARVEEN_PG_URL = the app role of a fresh test database); a mutating
// verb with the agent-session marker is refused (exit 77, one stderr line, no token file, no user) and writes one audit row
// with the verb only; a read verb is never refused. The pure decision cells stay in agent-session-guard.test.ts.
// Neutral fixtures only (agent-a, alice).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_SESSION_ENV } from '../../agent-session-guard.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const REPO = join(__dirname, '..', '..', '..')
const TSX = join(REPO, 'node_modules', '.bin', 'tsx')

let db: PgTestDb
let storeDir: string

beforeAll(async () => {
  db = await createPgTestDb()
  storeDir = mkdtempSync(join(tmpdir(), 'pg-guard-cli-'))
})

afterAll(async () => {
  if (storeDir) rmSync(storeDir, { recursive: true, force: true })
  if (db) await db.close()
})

function cli(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, MARVEEN_PG_URL: db.appUrl, MARVEEN_STORE_DIR: storeDir, CLAUDECLAW_ENV_DIR: storeDir, DASHBOARD_TOKEN: '', ...extraEnv,
  }
  return spawnSync(TSX, [script, ...args], { cwd: REPO, encoding: 'utf-8', env, timeout: 120_000 })
}

const refusedRows = async () =>
  (await db.pool.query<{ key: string; old_value: string | null; new_value: string | null; actor: string }>(
    "SELECT key, old_value, new_value, actor FROM config_change_log WHERE key = 'security.cli_refused' ORDER BY id",
  )).rows

describe('agent-tokens CLI on PostgreSQL: the refusal of the mutating verbs (the real script)', () => {
  it('a mutating verb with the agent-session marker exits 77, writes one line, and creates no token file', () => {
    const r = cli('scripts/agent-tokens.ts', ['issue-operator'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const refusals = r.stderr.split('\n').filter((l) => l.includes('agent-tokens: refused'))
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toContain('refused (issue-operator)')
    expect(existsSync(join(storeDir, '.operator-token'))).toBe(false)
  }, 130_000)

  it('the refusal writes one audit row with the verb only (config_change_log, actor cli, no value)', async () => {
    const before = (await refusedRows()).length
    const r = cli('scripts/agent-tokens.ts', ['issue-operator'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const rows = (await refusedRows()).slice(before)
    expect(rows).toEqual([{ key: 'security.cli_refused', old_value: null, new_value: 'issue-operator', actor: 'cli' }])
  }, 130_000)

  it('a read verb with the marker is never refused', () => {
    const r = cli('scripts/agent-tokens.ts', ['check'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).not.toBe(77)
    expect(r.stderr).not.toContain('agent-tokens: refused')
  }, 130_000)

  it('a positive signal and a database that cannot be reached: no mutation, no token file', () => {
    const r = cli('scripts/agent-tokens.ts', ['issue-operator'], {
      [AGENT_SESSION_ENV]: 'agent-a', MARVEEN_PG_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    })
    expect(r.status).not.toBe(0)
    expect(existsSync(join(storeDir, '.operator-token'))).toBe(false)
  }, 130_000)
})

describe('dashboard-user CLI on PostgreSQL: the refusal of the mutating verbs (the real script)', () => {
  it('a mutating verb with the agent-session marker exits 77, writes one line, and creates no user', () => {
    const r = cli('scripts/dashboard-user.ts', ['add', 'alice'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const refusals = r.stderr.split('\n').filter((l) => l.includes('dashboard-user: refused'))
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toContain('refused (add)')
    const after = cli('scripts/dashboard-user.ts', ['list'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(after.status, after.stderr).toBe(0)
    expect(after.stdout).not.toContain('alice')
  }, 130_000)

  it('the read verb list with the marker is never refused', () => {
    const r = cli('scripts/dashboard-user.ts', ['list'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toContain('dashboard-user: refused')
  }, 130_000)

  it('the refusal writes one audit row with the verb only, never the username (config_change_log, actor cli)', async () => {
    const before = (await refusedRows()).length
    const r = cli('scripts/dashboard-user.ts', ['add', 'alice'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status).toBe(77)
    const rows = (await refusedRows()).slice(before)
    expect(rows).toEqual([{ key: 'security.cli_refused', old_value: null, new_value: 'add', actor: 'cli' }])
    expect(JSON.stringify(rows)).not.toContain('alice')
  }, 130_000)
})
