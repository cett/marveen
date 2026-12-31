// The memory maintenance over every tenant (src/db/memory-maintenance-all.ts, scripts/memory-maintenance.ts), on a real
// PostgreSQL as the application role.
//
// The reason it exists: the HTTP routes run in the context of their caller, and the main agent's token is a `default`
// tenant caller, so under row-level security every other tenant's memories were never maintained.
//
// The cells (neutral fixtures only: default, tenant-a, tenant-b, tenant-off, agent-a, agent-b, marker- contents):
//   - the control: what the route runs under a default-tenant caller leaves the other tenants' rows as they are;
//   - the run, started by a default-tenant caller, moves and prunes in every tenant, a disabled one included;
//   - two tenants with identical embeddings get links inside each tenant and none between them;
//   - every resort happens before the first link;
//   - one tenant's failure leaves the others done, that tenant gets no link upkeep, and no content or id comes out;
//   - memories that cannot be linked are the finding code 42;
//   - the dry run writes nothing and counts what the run then does;
//   - the real command (runner, script, shell wrapper) as a child process.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { bootPgBackend, closePgBackend } from '../../db/pg-boot.js'
import { runAsRequest } from '../../db/background-jobs.js'
import { runMemoryMaintenance } from '../../db/observability.js'
import { EMBEDDING_DIM, floatsToBlob } from '../../db/vector.js'
import { maintenanceErrorCode, previewMemoryMaintenanceForAllTenants, runMemoryMaintenanceCli, runMemoryMaintenanceForAllTenants } from '../../db/memory-maintenance-all.js'

const DAY = 86400
const now = () => Math.floor(Date.now() / 1000)
/** The worst-case caller: the main agent's token, an admin role bound to the `default` tenant. */
const asMainToken = <T>(fn: () => Promise<T>): Promise<T> =>
  runAsRequest({ authenticated: true, role: 'admin', tenantId: 'default' }, fn)

/** tenant-off is disabled: it is maintained all the same. */
const TENANTS = ['default', 'tenant-a', 'tenant-b', 'tenant-off']
const VECTOR = floatsToBlob(Array.from({ length: EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0.5)))

let db: PgTestDb

async function memory(
  tenant: string,
  label: string,
  opts: { category?: 'warm' | 'cold'; age?: number; agent?: string; embedding?: Buffer } = {},
): Promise<number> {
  const at = now() - (opts.age ?? 40) * DAY
  const r = await db.pool.query<{ id: number }>(
    `INSERT INTO memories (tenant_id, chat_id, content, sector, created_at, accessed_at, agent_id, category, embedding_blob)
     VALUES ($1, 'c', $2, 'semantic', $3, $3, $4, $5, $6) RETURNING id`,
    [tenant, `marker-${tenant}-${label}`, at, opts.agent ?? 'agent-a', opts.category ?? 'warm', opts.embedding ?? null],
  )
  return r.rows[0]!.id
}

/** Per tenant: one warm memory to archive, one cold memory to bring back, one expired version, one decayed link. */
async function seedMoves(tenant: string): Promise<{ toCold: number; toWarm: number }> {
  const toCold = await memory(tenant, 'to-cold')
  const toWarm = await memory(tenant, 'to-warm', { category: 'cold', age: 60 })
  for (const agent of ['agent-a', 'agent-b']) {
    await db.pool.query("INSERT INTO span_reads (agent_id, memory_id, read_at, context) VALUES ($1, $2, $3, 'search')", [agent, toWarm, now() - DAY])
  }
  await db.pool.query(
    "INSERT INTO memory_versions (memory_id, content, category, changed_at, changed_by, change_type) VALUES ($1, 'old', 'warm', $2, 'agent-a', 'update')",
    [toCold, now() - 200 * DAY],
  )
  await db.pool.query("INSERT INTO memory_links (src_id, dst_id, link_type, weight) VALUES ($1, $2, 'explicit', 0.05)", [toCold, toWarm])
  return { toCold, toWarm }
}

/** Recently touched memories with the same embedding in every tenant: each must link to its own tenant's twin only. */
async function seedTwins(tenant: string, count = 2): Promise<number[]> {
  const out: number[] = []
  for (let i = 0; i < count; i++) out.push(await memory(tenant, `twin-${i}`, { age: 1, agent: 'import', embedding: VECTOR }))
  return out
}

const categoryOf = async (id: number): Promise<string> =>
  (await db.pool.query<{ category: string }>('SELECT category FROM memories WHERE id = $1', [id])).rows[0]!.category

const linksByTenant = async (): Promise<Record<string, number>> => {
  const rows = await db.pool.query<{ pair: string; n: number }>(
    `SELECT s.tenant_id || '>' || d.tenant_id AS pair, count(*)::int AS n FROM memory_links l
       JOIN memories s ON s.id = l.src_id JOIN memories d ON d.id = l.dst_id
      WHERE l.link_type = 'semantic' GROUP BY 1`,
  )
  return Object.fromEntries(rows.rows.map((r) => [r.pair, r.n]))
}

/** Every row of the four tables the maintenance writes. */
const snapshot = async (): Promise<unknown> => ({
  memories: (await db.pool.query('SELECT id, category, updated_at, embedding_blob IS NOT NULL AS embedded FROM memories ORDER BY id')).rows,
  versions: (await db.pool.query('SELECT * FROM memory_versions ORDER BY id')).rows,
  links: (await db.pool.query('SELECT * FROM memory_links ORDER BY id')).rows,
  embeddings: (await db.pool.query('SELECT memory_id FROM memory_embeddings ORDER BY memory_id')).rows,
})

/** A trigger that refuses a write and quotes the row in its message, the way a database error can. */
async function refuse(name: string, table: string, event: string, when: string, quoted: string): Promise<void> {
  await db.pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'refused row %', ${quoted}; END $f$`)
  await db.pool.query(`CREATE TRIGGER ${name} BEFORE ${event} ON ${table} FOR EACH ROW ${when} EXECUTE FUNCTION ${name}()`)
}

const dropTriggers = async (): Promise<void> => {
  await db.pool.query('DROP FUNCTION IF EXISTS refuse_resort() CASCADE')
  await db.pool.query('DROP FUNCTION IF EXISTS refuse_link() CASCADE')
  await db.pool.query('DROP FUNCTION IF EXISTS record_step() CASCADE')
  await db.pool.query('DROP TABLE IF EXISTS steps')
}

beforeAll(async () => {
  db = await createPgTestDb()
  for (const id of TENANTS.filter((t) => t !== 'default')) {
    await db.pool.query('INSERT INTO tenants (id, display_name, created_at) VALUES ($1, $1, 1) ON CONFLICT DO NOTHING', [id])
  }
  await db.pool.query("UPDATE tenants SET disabled_at = 1 WHERE id = 'tenant-off'")
  await bootPgBackend({ url: db.appUrl })
})

afterAll(async () => {
  await closePgBackend()
  if (db) await db.close()
})

beforeEach(async () => {
  // the embedder is out of reach: a moved memory is "recently touched" and would otherwise be sent to a local model
  vi.stubGlobal('fetch', () => Promise.reject(new Error('no embedder in this test')))
  await dropTriggers()
  await db.pool.query('TRUNCATE memories, memory_versions, memory_links, span_reads, memory_embeddings RESTART IDENTITY CASCADE')
})

describe('the maintenance of every tenant', () => {
  it('control: what the HTTP route runs under a default-tenant caller leaves the other tenants as they are', async () => {
    const mine = await seedMoves('default')
    const theirs = await seedMoves('tenant-a')

    await asMainToken(() => runMemoryMaintenance())

    expect(await categoryOf(mine.toCold)).toBe('cold')
    expect(await categoryOf(theirs.toCold)).toBe('warm')
    expect(await categoryOf(theirs.toWarm)).toBe('cold')
  })

  it('started by a default-tenant caller it moves and prunes in every tenant, a disabled one included', async () => {
    const seeded = new Map<string, { toCold: number; toWarm: number }>()
    for (const t of TENANTS) seeded.set(t, await seedMoves(t))

    const { totals, errorCodes } = await asMainToken(() => runMemoryMaintenanceForAllTenants())

    for (const t of TENANTS) {
      expect(await categoryOf(seeded.get(t)!.toCold), t).toBe('cold')
      expect(await categoryOf(seeded.get(t)!.toWarm), t).toBe('warm')
    }
    expect(errorCodes).toEqual([])
    expect(totals).toMatchObject({
      tenants: 4, resortFailed: 0, linkUpkeepFailed: 0, warmToCold: 4, coldToWarm: 4, prunedVersions: 4, linksPruned: 4, memoriesNotLinked: 0,
    })
  })

  it('identical embeddings in two tenants make links inside each tenant and none between them', async () => {
    await seedTwins('tenant-a')
    await seedTwins('tenant-b')

    const { totals } = await asMainToken(() => runMemoryMaintenanceForAllTenants())

    expect(await linksByTenant()).toEqual({ 'tenant-a>tenant-a': 2, 'tenant-b>tenant-b': 2 })
    expect(totals.linksCreated).toBe(4)
  })

  it('resorts every tenant before the first link', async () => {
    for (const t of TENANTS) {
      await seedMoves(t)
      await seedTwins(t)
    }
    await db.pool.query('CREATE TABLE steps (seq bigserial, step text)')
    await db.pool.query(`CREATE FUNCTION record_step() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
      $f$ BEGIN INSERT INTO public.steps (step) VALUES (TG_ARGV[0]); RETURN NEW; END $f$`)
    await db.pool.query("CREATE TRIGGER step_resort AFTER UPDATE OF category ON memories FOR EACH ROW EXECUTE FUNCTION record_step('resort')")
    await db.pool.query("CREATE TRIGGER step_link AFTER INSERT ON memory_links FOR EACH ROW EXECUTE FUNCTION record_step('link')")

    await asMainToken(() => runMemoryMaintenanceForAllTenants())

    const steps = (await db.pool.query<{ step: string }>('SELECT step FROM steps ORDER BY seq')).rows.map((r) => r.step)
    expect(steps.filter((s) => s === 'resort')).toHaveLength(8)
    expect(steps.filter((s) => s === 'link').length).toBeGreaterThan(0)
    expect(steps.lastIndexOf('resort')).toBeLessThan(steps.indexOf('link'))
  })

  it('a tenant whose resort fails gets no link upkeep, the others are done, and only a count and a code come out', async () => {
    const a = await seedMoves('tenant-a')
    const b = await seedMoves('tenant-b')
    await seedTwins('tenant-a')
    await seedTwins('tenant-b')
    await refuse('refuse_resort', 'memories', 'UPDATE', "WHEN (NEW.tenant_id = 'tenant-a')", 'NEW.content')

    const out: string[] = []
    const err: string[] = []
    const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out.push(String(s)); return true })
    const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => { err.push(String(s)); return true })
    let code: number
    try {
      code = await asMainToken(() => runMemoryMaintenanceCli(false))
    } finally {
      o.mockRestore()
      e.mockRestore()
    }

    expect(code).toBe(1)
    expect(await categoryOf(a.toCold)).toBe('warm')
    expect(await categoryOf(b.toCold)).toBe('cold')
    expect(await linksByTenant()).toEqual({ 'tenant-b>tenant-b': 2 })
    const report = out.find((l) => l.startsWith('{'))!
    expect(JSON.parse(report)).toMatchObject({ tenants: 4, resortFailed: 1, warmToCold: 1 })
    const alert = err.find((l) => l.startsWith('memory-maintenance:'))!
    expect(alert).toBe('memory-maintenance: of 4 tenants 1 failed the resort and 0 the link upkeep (P0001)\n')
    for (const text of [report, alert]) expect(text).not.toMatch(/marker-|tenant-[ab]/)
  })

  it('a memory that cannot be linked is the finding code 42, every tenant still maintained', async () => {
    const ids = await seedTwins('tenant-a', 3)
    const other = await seedMoves('tenant-b')
    await refuse('refuse_link', 'memory_links', 'INSERT', `WHEN (NEW.src_id = ${ids[0]})`, 'NEW.src_id')

    const e = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const o = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    let code: number
    let said: string
    try {
      code = await asMainToken(() => runMemoryMaintenanceCli(false))
      said = e.mock.calls.map((c) => String(c[0])).join('')
    } finally {
      e.mockRestore()
      o.mockRestore()
    }

    expect(code).toBe(42)
    expect(said).toContain('could not link 1 memories')
    expect(await categoryOf(other.toCold)).toBe('cold')
  })

  it('the dry run writes nothing and counts what the run then does', async () => {
    for (const t of TENANTS) await seedMoves(t)
    await seedTwins('tenant-a')
    // one tenant with more, so that a total cannot be right by counting a single tenant several times
    await memory('tenant-b', 'second-old-warm')
    const before = await snapshot()

    const { totals: preview, errorCodes } = await asMainToken(() => previewMemoryMaintenanceForAllTenants())

    expect(await snapshot()).toEqual(before)
    expect(errorCodes).toEqual([])
    expect(preview).toEqual({ tenants: 4, failed: 0, warmToCold: 5, coldToWarm: 4, prunedVersions: 4, linksPruned: 4 })

    const { totals } = await asMainToken(() => runMemoryMaintenanceForAllTenants())
    expect({
      warmToCold: totals.warmToCold, coldToWarm: totals.coldToWarm, prunedVersions: totals.prunedVersions, linksPruned: totals.linksPruned,
    }).toEqual({ warmToCold: 5, coldToWarm: 4, prunedVersions: 4, linksPruned: 4 })
  })
})

describe('what a failure is called in the output', () => {
  it('is the error code, else the class name, never the message or a code that is not one', () => {
    expect(maintenanceErrorCode(Object.assign(new Error('marker-row'), { code: '42501' }))).toBe('42501')
    expect(maintenanceErrorCode(new TypeError('marker-row'))).toBe('TypeError')
    expect(maintenanceErrorCode(Object.assign(new Error('marker-row'), { code: 'refused row marker-row' }))).toBe('Error')
    expect(maintenanceErrorCode(Object.assign(new Error('x'), { name: 'row marker-row' }))).toBe('unknown')
    expect(maintenanceErrorCode(undefined)).toBe('unknown')
  })
})

const ROOT = join(__dirname, '..', '..', '..')
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')

describe('the command, as a child process (the real runner, script and shell wrapper)', () => {
  let storeDir: string
  beforeAll(() => { storeDir = mkdtempSync(join(tmpdir(), 'mm-pg-script-')) })
  afterAll(() => { rmSync(storeDir, { recursive: true, force: true }) })

  function run(command: string, args: string[], pgUrl = db.appUrl): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '', HOME: storeDir, CLAUDECLAW_ENV_DIR: storeDir, SECRET_MOUNT_DIR: storeDir,
        MARVEEN_STORE_DIR: storeDir, MARVEEN_PG_URL: pgUrl, OLLAMA_URL: 'http://127.0.0.1:9',
        // a debug level in the environment must not bring log lines (and with them error objects) back
        LOG_LEVEL: 'debug',
      }
      const p = spawn(command, args, { cwd: ROOT, env })
      let stdout = ''
      let stderr = ''
      p.stdout.on('data', (d) => { stdout += d })
      p.stderr.on('data', (d) => { stderr += d })
      p.on('close', (status) => resolve({ status, stdout, stderr }))
    })
  }
  const command = (...args: string[]) => run(TSX, ['scripts/with-config.ts', 'memory-maintenance', ...args])

  it('--dry-run: exit 0, one JSON line of totals, nothing on stderr, nothing written', async () => {
    await seedMoves('tenant-a')
    const before = await snapshot()

    const r = await command('--dry-run')

    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toBe('')
    expect(r.stdout.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(r.stdout)).toEqual({ dryRun: true, tenants: 4, failed: 0, warmToCold: 1, coldToWarm: 1, prunedVersions: 1, linksPruned: 1 })
    expect(await snapshot()).toEqual(before)
  }, 120_000)

  it('--apply: writes, exit 0, one JSON line of totals', async () => {
    const theirs = await seedMoves('tenant-a')

    const r = await command('--apply')

    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toBe('')
    expect(JSON.parse(r.stdout)).toMatchObject({ tenants: 4, resortFailed: 0, warmToCold: 1, coldToWarm: 1, prunedVersions: 1 })
    expect(await categoryOf(theirs.toCold)).toBe('cold')
  }, 120_000)

  it.each([
    { name: 'no switch', args: [] },
    { name: 'both switches', args: ['--apply', '--dry-run'] },
    { name: 'both switches, the other way round', args: ['--dry-run', '--apply'] },
    { name: 'a switch twice', args: ['--apply', '--apply'] },
    { name: 'a mistyped switch', args: ['--dryrun'] },
    { name: 'a word without dashes', args: ['apply'] },
  ])('$name: the usage line, exit 2, nothing written', async ({ args }) => {
    await seedMoves('tenant-a')
    const before = await snapshot()

    const r = await command(...args)

    expect(r.status).toBe(2)
    expect(r.stderr).toBe('usage: memory-maintenance --apply | --dry-run\n')
    expect(r.stdout).toBe('')
    expect(await snapshot()).toEqual(before)
  }, 120_000)

  // A server nothing listens on: a command line that is refused must say so without trying to connect. The accepted one is the
  // control that this URL does fail as soon as the database is opened.
  it('a refused command line does not open the database', async () => {
    const nowhere = 'postgres://marveen_app:x@127.0.0.1:9/none'
    const args = ['scripts/with-config.ts', 'memory-maintenance']

    const refused = await run(TSX, args, nowhere)
    const accepted = await run(TSX, [...args, '--dry-run'], nowhere)

    expect(refused).toEqual({ status: 2, stdout: '', stderr: 'usage: memory-maintenance --apply | --dry-run\n' })
    expect(accepted.status).toBe(1)
    expect(accepted.stderr).toContain('with-config:')
  }, 120_000)

  it('the shell wrapper maintains a foreign tenant, exit 0', async () => {
    const theirs = await seedMoves('tenant-a')

    const r = await run('bash', ['scripts/memory-maintenance.sh', 'agent-a'])

    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).toBe('')
    expect(await categoryOf(theirs.toCold)).toBe('cold')
  }, 120_000)

  it('a refused row ends as exit 1 with one line that quotes neither the row nor the tenant', async () => {
    await seedMoves('tenant-a')
    await refuse('refuse_resort', 'memories', 'UPDATE', "WHEN (NEW.tenant_id = 'tenant-a')", 'NEW.content')

    const r = await run('bash', ['scripts/memory-maintenance.sh', 'agent-a'])

    expect(r.status).toBe(1)
    expect(r.stderr.split('\n')[0]).toBe('memory-maintenance: of 4 tenants 1 failed the resort and 0 the link upkeep (P0001)')
    expect(r.stdout + r.stderr).not.toMatch(/marker-|tenant-a/)
  }, 120_000)
})
