// The entry refusal of scripts/dashboard-url.ts and scripts/remote-access-enroll.ts on PostgreSQL: inside an agent session the
// real script exits 77 at its entry, with ONE stderr line and ONE audit row that names the script only, and writes nothing to
// the ssh dir. The run uses the disposable test cluster (FLEET_PG_URL = the app role of a fresh test database).
// The owner-path cell stays in break-glass-entry-refusal.test.ts (it depends on the owner terminal, not on the backend).
// Neutral fixtures only (device-x, a fixture key line).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_SESSION_ENV } from '../../agent-session-guard.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

const REPO = join(__dirname, '..', '..', '..')
const TSX = join(REPO, 'node_modules', '.bin', 'tsx')
const SCRIPTS = ['dashboard-url', 'remote-access-enroll'] as const

let db: PgTestDb
let storeDir: string
let sshDir: string

beforeAll(async () => {
  db = await createPgTestDb()
  storeDir = mkdtempSync(join(tmpdir(), 'pg-bg-entry-store-'))
  sshDir = mkdtempSync(join(tmpdir(), 'pg-bg-entry-ssh-'))
})

afterAll(async () => {
  if (storeDir) rmSync(storeDir, { recursive: true, force: true })
  if (sshDir) rmSync(sshDir, { recursive: true, force: true })
  if (db) await db.close()
})

function run(script: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, FLEET_PG_URL: db.appUrl, FLEET_STORE_DIR: storeDir, CLAUDECLAW_ENV_DIR: storeDir, FLEET_SSH_DIR: sshDir,
    DASHBOARD_TOKEN: '', WEB_PORT: '1', ...extraEnv,
  }
  // the client reads these two BEFORE WEB_PORT: inherited from the shell, they would point the owner-path run at a live dashboard
  delete env['DASHBOARD_BASE_URL']
  delete env['FLEET_WEB_PORT']
  delete env[AGENT_SESSION_ENV]
  // GATE-TWIN: the gate-side API client still reads the old names
  env['MARVEEN_STORE_DIR'] = storeDir
  delete env['MARVEEN_WEB_PORT']
  Object.assign(env, extraEnv)
  return spawnSync(TSX, [`scripts/${script}.ts`, ...args], { cwd: REPO, encoding: 'utf-8', env, timeout: 120_000 })
}

const refusedRows = async () =>
  (await db.pool.query<{ key: string; old_value: string | null; new_value: string | null; actor: string }>(
    "SELECT key, old_value, new_value, actor FROM config_change_log WHERE key = 'security.cli_refused' ORDER BY id",
  )).rows

describe('the break-glass entry refusal on PostgreSQL: the real scripts exit 77 at the entry', () => {
  it.each(SCRIPTS)('%s with the marker: exit 77, one refused line, nothing printed on stdout', (script) => {
    const r = run(script, [], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(77)
    expect(r.stdout).toBe('')
    expect(r.stderr.split('\n').filter((l) => l.includes(`${script}: refused`))).toHaveLength(1)
  }, 130_000)

  it.each(SCRIPTS)('%s with the marker: one audit row that names the script only (config_change_log, actor cli)', async (script) => {
    const before = (await refusedRows()).length
    const r = run(script, ['--name', 'device-x', 'ssh-ed25519 AAAAexample marveen-remote:fixture'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(77)
    const rows = (await refusedRows()).slice(before)
    expect(rows).toEqual([{ key: 'security.cli_refused', old_value: null, new_value: script, actor: 'cli' }])
    expect(JSON.stringify(rows)).not.toContain('device-x')
    expect(JSON.stringify(rows)).not.toContain('AAAAexample')
  }, 130_000)

  it('remote-access-enroll with the marker writes no authorized_keys and creates nothing in the ssh dir', () => {
    const r = run('remote-access-enroll', ['ssh-ed25519 AAAAexample marveen-remote:fixture'], { [AGENT_SESSION_ENV]: 'agent-a' })
    expect(r.status, r.stderr).toBe(77)
    expect(existsSync(join(sshDir, 'authorized_keys'))).toBe(false)
    expect(readdirSync(sshDir)).toEqual([])
    expect(r.stderr).not.toContain('AAAAexample')
  }, 130_000)
})
