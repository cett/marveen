// The read of the per-tenant count on PostgreSQL (src/db/tenant-counts.ts readTenantCounts): one GROUP BY tenant_id per table, so
// two tenants with their own rows are counted separately, and a tenant with no rows in a table counts zero there. Runs as the
// application role on the isolated cluster (the same harness as the other PG cells).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { createPgTestDb, PG_TEST_BACKUP_ROLE, pgTestRoleUrl, type PgTestDb } from '../helpers/pg-test-db.js'
import { readTenantCounts } from '../../db/tenant-counts.js'

let db: PgTestDb
beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(db.appDbx())
})
afterAll(async () => { setBackend(null); await db.close() })

beforeEach(async () => {
  await db.pool.query("DELETE FROM memories WHERE content LIKE 'tc-%'")
  await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tc-a', 'Count A', 1), ('tc-b', 'Count B', 1) ON CONFLICT DO NOTHING")
})

async function addMemories(tenant: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await db.pool.query(
      "INSERT INTO memories (tenant_id, chat_id, content, sector, agent_id, created_at, accessed_at) VALUES ($1, 'tc-chat', $2, 'semantic', 'agent-a', 1, 1)",
      [tenant, `tc-${tenant}-${i}`],
    )
  }
}

describe('the per-tenant count reads every tenant, one GROUP BY per table, on PostgreSQL', () => {
  it('two tenants with their own memories are counted separately; a tenant with none in a table counts zero there', async () => {
    await addMemories('tc-a', 3)
    await addMemories('tc-b', 1)
    const { tenants, counts } = await readTenantCounts()
    expect(tenants).toEqual(expect.arrayContaining(['tc-a', 'tc-b']))
    expect(counts.memories['tc-a']).toBe(3)
    expect(counts.memories['tc-b']).toBe(1)
    expect(counts.artifacts['tc-a'] ?? 0).toBe(0)
  })
})

// `npm run tenant-count` on PostgreSQL as a child process: the real runner (scripts/with-config.ts, which loads the configuration
// snapshot before the script is imported) and the real scripts/tenant-count.ts, with the URL in its environment and a throw-away
// store directory. Neutral fixtures only (tc-big).
const ROOT = join(__dirname, '..', '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

describe('npm run tenant-count on PostgreSQL (the real runner and script, a child process)', () => {
  let storeDir: string
  beforeAll(() => { storeDir = mkdtempSync(join(tmpdir(), 'tc-pg-script-')) })
  afterAll(() => { rmSync(storeDir, { recursive: true, force: true }) })

  function run(pgUrl: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '', HOME: storeDir, CLAUDECLAW_ENV_DIR: storeDir, SECRET_MOUNT_DIR: storeDir,
        MARVEEN_STORE_DIR: storeDir, MARVEEN_PG_URL: pgUrl,
      }
      const p = spawn(TSX, ['scripts/with-config.ts', 'tenant-count'], { cwd: ROOT, env })
      let stdout = ''
      let stderr = ''
      p.stdout.on('data', (d) => { stdout += d })
      p.stderr.on('data', (d) => { stderr += d })
      p.on('close', (status) => resolve({ status, stdout, stderr }))
    })
  }

  it('a tenant with 15000 memories, as the application role: exit 42 and the WARN line on stdout', async () => {
    await db.pool.query("INSERT INTO tenants (id, display_name, created_at) VALUES ('tc-big', 'Count Big', 1) ON CONFLICT DO NOTHING")
    await db.pool.query(
      "INSERT INTO memories (tenant_id, chat_id, content, sector, agent_id, created_at, accessed_at) SELECT 'tc-big', 'tc-chat', 'tc-big-' || g, 'semantic', 'agent-a', 1, 1 FROM generate_series(1, 15000) AS g",
    )
    const out = await run(db.appUrl)
    expect(out.status, out.stderr).toBe(42)
    expect(out.stdout).toContain('WARN tenant tc-big: memories 15000 rows (warn at 15000)')
    expect(out.stderr).not.toMatch(/^\s+at /m)
  }, 120_000)

  it('a boot refusal (the BYPASSRLS backup role: the role check refuses it): exit 1, one line on stderr, no stack trace', async () => {
    // the backup role is the harness role with BYPASSRLS, so the boot's role check refuses it; its URL carries the harness password
    // (a superuser URL would need the host's ~/.pgpass, which the isolated HOME of this cell does not have)
    // the snapshot read (system_config) runs before the boot: the role may read it, as the backup role of the harness does in its own cells
    await db.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${PG_TEST_BACKUP_ROLE}`)
    const out = await run(pgTestRoleUrl(db.url, db.name, PG_TEST_BACKUP_ROLE))
    expect(out.status, out.stdout).toBe(1)
    expect(out.stdout).toBe('')
    expect(out.stderr.split('\n').filter((l) => l.startsWith('tenant-count:'))).toEqual(['tenant-count: the database could not be opened'])
    expect(out.stderr).not.toMatch(/^\s+at /m)
  }, 120_000)
})
