// The command body of the per-tenant count (src/db/tenant-counts.ts runTenantCountCli): its exit code and its output, with the read
// answered by a stub. A read that fails is exit 1 with one stderr line; a count with a tenant at the WARN line is exit 42 with the
// WARN line on stdout.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dbx } from '../db/facade.js'
import { runTenantCountCli, TENANT_COUNT_EXIT_FINDINGS } from '../db/tenant-counts.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the count command body', () => {
  it('a failed read is exit 1 with one line on stderr and nothing on stdout', async () => {
    vi.spyOn(dbx, 'all').mockRejectedValue(new Error('read failed'))
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const code = await runTenantCountCli()
    expect(code).toBe(1)
    expect(out).not.toHaveBeenCalled()
    expect(err.mock.calls.map((c) => String(c[0])).join('')).toContain('the count could not be read')
  })

  it('a tenant at the WARN line is exit 42 and the WARN line is on stdout', async () => {
    vi.spyOn(dbx, 'all').mockImplementation((sql: string) => {
      if (sql.includes('FROM tenants')) return Promise.resolve([{ id: 'tc-a' }] as never)
      return Promise.resolve([{ tenant_id: 'tc-a', n: 15000 }] as never)
    })
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const code = await runTenantCountCli()
    expect(code).toBe(TENANT_COUNT_EXIT_FINDINGS)
    expect(out.mock.calls.map((c) => String(c[0])).join('')).toContain('WARN tenant tc-a: memories 15000 rows (warn at 15000)')
  })
})

describe('the count script against an unreachable database', () => {
  it('exits 1 with one line and no stack trace when the database cannot be opened', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tenant-count-'))
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '', HOME: dir, CLAUDECLAW_ENV_DIR: dir, SECRET_MOUNT_DIR: dir, MARVEEN_STORE_DIR: dir,
      MARVEEN_PG_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    }
    const r = spawnSync(join(process.cwd(), 'node_modules', '.bin', 'tsx'), [join(process.cwd(), 'scripts', 'tenant-count.ts')], {
      encoding: 'utf-8', env, timeout: 120_000,
    })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('tenant-count: the database could not be opened')
    expect(r.stderr).not.toMatch(/^\s+at /m)
  }, 130_000)
})

