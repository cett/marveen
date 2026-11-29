// install-seed-tenant and materialize-skills on a REACHABLE PostgreSQL, through scripts/with-config.ts (the form of the npm
// script): the runner loads the config snapshot, then the script refuses (exit 1, one stderr line) before it imports the
// database module or opens a connection of its own. materialize-skills --dry-run (a filesystem scan) still runs. The cells
// without a server are in src/__tests__/seed-tools-pg-refusal.test.ts.
//
// Neutral fixtures only. The store and the home are throwaway directories.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgTestDb, PG_TEST_APP_ROLE, type PgTestDb } from '../helpers/pg-test-db.js'

const ROOT = join(__dirname, '..', '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

let db: PgTestDb
let dir: string
beforeAll(async () => {
  db = await createPgTestDb()
  dir = mkdtempSync(join(tmpdir(), 'seed-tools-pg-'))
  mkdirSync(join(dir, 'home'), { recursive: true })
})
afterAll(async () => {
  await db.close()
  rmSync(dir, { recursive: true, force: true })
})

function runner(name: string, args: string[]) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: join(dir, 'home'), MARVEEN_STORE_DIR: join(dir, 'store'), CLAUDECLAW_ENV_DIR: dir, MARVEEN_PG_URL: db.appUrl,
    }
    delete env['MARVEEN_PG_MIGRATE_URL']
    const p = spawn(TSX, ['scripts/with-config.ts', name, ...args], { cwd: ROOT, env })
    let stdout = ''
    let stderr = ''
    p.stdout.on('data', (d) => { stdout += d })
    p.stderr.on('data', (d) => { stderr += d })
    p.on('close', (status) => resolve({ status, stdout, stderr }))
    p.stdin.end()
  })
}

const tenantMainAgent = async () => (await db.pool.query("SELECT main_agent_id FROM tenants WHERE id = 'default'")).rows[0]?.main_agent_id ?? null

describe('the seed tools on PostgreSQL, through the runner', () => {
  it('install-seed-tenant refuses, exit 1, and the tenant row is not touched', async () => {
    const before = await tenantMainAgent()
    const r = await runner('install-seed-tenant', ['--main-agent-id', 'agent-x'])
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toContain("install-seed-tenant: not for a PostgreSQL install: the default tenant's main agent follows MAIN_AGENT_ID of the .env\n")
    expect(r.stdout).toBe('')
    expect(await tenantMainAgent()).toBe(before)
    expect(before).not.toBe('agent-x')
  }, 180_000)

  it('materialize-skills refuses, exit 1, and no skill row is inserted', async () => {
    const count = async () => Number((await db.pool.query('SELECT COUNT(*) AS n FROM skills')).rows[0].n)
    const before = await count()
    const r = await runner('materialize-skills', [])
    expect(r.status, r.stderr).toBe(1)
    expect(r.stderr).toContain('materialize-skills: not for a PostgreSQL install: the skills are in the database\n')
    expect(r.stdout).toBe('')
    expect(await count()).toBe(before)
  }, 180_000)

  it('materialize-skills --dry-run is not refused: it scans the files, exits 0 and opens no connection of the application role', async () => {
    const r = await runner('materialize-skills', ['--dry-run'])
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/^Found \d+ file-based skill\(s\)\.\n\[dry-run\] Would seed \(INSERT OR IGNORE\):\n/)
    // the failure the direct form ends in is not what this exit 0 hides
    expect(r.stderr).not.toContain('ConfigSnapshotMissingError')
    expect(r.stderr).not.toContain('not for a PostgreSQL install')
    // the runner's snapshot read is over and the process has exited: nothing of the application role is left IN THIS TEST'S
    // DATABASE. pg_stat_activity is cluster-wide: the count is scoped to the database of this file (the test cluster is shared
    // with the other PG files of the same run, which hold application-role connections of their own in their own databases).
    const open = Number((await db.pool.query(
      'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE usename = $1 AND datname = current_database() AND pid <> pg_backend_pid()',
      [PG_TEST_APP_ROLE],
    )).rows[0].n)
    expect(open).toBe(0)
  }, 180_000)
})
