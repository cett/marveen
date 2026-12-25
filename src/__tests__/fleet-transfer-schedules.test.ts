// Round-trip coverage for the DB-based `schedules` table (dashboard-schedule-crud
// API) in fleet export/import. Previously the fleet snapshot only captured the
// file-based scheduledTasks[] -- any schedule created through the DB-backed API
// silently vanished on export, so a fleet migration lost every such schedule.
//
// Uses the REAL db (one clone per test through useTestDb) so exportFleet()/importFleet()
// exercise real SQL against the real schedules schema, and the REAL node:fs (pointed at a
// throwaway temp dir via PROJECT_ROOT/STORE_DIR) rather than a mocked fs -- a
// mocked readdirSync would also break db-migrations.ts's real migration-file
// loading, since it isn't scoped to only fleet-transfer.ts's own fs calls.
//
// PostgreSQL module run: the "fresh target" the SQLite version made by re-opening an empty
// database is made by removing the schedules and the tenants of the test through the facade.
// schedules.tenant_id is NOT NULL on PostgreSQL, so a bundle row with no tenant cannot be
// seeded there: that case is written into the bundle by hand, the import's handling of it is the same.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { dbx } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

const { TMP_ROOT, STORE_DIR, TASKS_DIR } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'fleet-schedules-test-'))
  return { TMP_ROOT: root, STORE_DIR: join(root, 'store'), TASKS_DIR: join(root, 'tasks') }
})

afterAll(() => {
  const { rmSync } = require('node:fs') // eslint-disable-line @typescript-eslint/no-require-imports
  rmSync(TMP_ROOT, { recursive: true, force: true })
})

// The main agent's channel pairing is written under the home directory: keep it in the throwaway root, not the real one.
vi.mock('node:os', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:os')>()), homedir: () => TMP_ROOT }))
vi.mock('../logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../web/agent-config.js', () => ({ AGENTS_BASE_DIR: '/mock/agents', listAgentNames: () => [] }))
// A real write: the import stages each file and renames it into place after the commit.
vi.mock('../web/atomic-write.js', async () => {
  const { writeFileSync } = await import('node:fs')
  return { atomicWriteFileSync: (path: string, content: string) => writeFileSync(path, content, 'utf-8') }
})
vi.mock('../web/scheduled-tasks-io.js', () => ({ SCHEDULED_TASKS_DIR: TASKS_DIR }))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: STORE_DIR }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: TMP_ROOT,
  STORE_DIR,
  MAIN_AGENT_ID: 'agent-a',
  BOT_NAME: 'TestBot',
  BRAND_NAME: 'TestBot',
  OWNER_NAME: 'test',
  CHANNEL_PROVIDER: 'telegram',
}))
vi.mock('../web/vault-bindings.js', () => ({ getBindings: () => [] }))
vi.mock('../env.js', () => ({ updateEnvFile: vi.fn() }))

useTestDb()

const MINIMAL_FLEET_FIELDS = {
  schemaVersion: 1,
  exportedAt: '2026-01-01T00:00:00.000Z',
  sourceHost: 'test-host',
  agents: [],
  skills: [],
  scheduledTasks: [],
  memories: [],
  dailyLogs: [],
  kanban: { cards: [], comments: [], cardEvents: [], labels: [], cardLabels: [] },
  ideaBox: { ideas: [], comments: [], statusLog: [] },
  dashboardSettings: { autonomy: {}, autoRestart: {}, agentsDesired: {}, norbertPersonal: {} },
}

const TENANTS_OF_TEST = ['tenant-known', 'tenant-elsewhere']

async function insertSchedule(overrides: Partial<{ id: string; enabled: number; agent: string; type: string; schedule: string; tenant_id: string | null }> = {}) {
  const now = Math.floor(Date.now() / 1000)
  await dbx.run(
    `INSERT INTO schedules (id, prompt, description, schedule, agent, type, enabled, tenant_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    overrides.id ?? 'morning-chain',
    'Run the morning chain',
    'desc',
    overrides.schedule ?? '0 7 * * *',
    overrides.agent ?? 'agent-a',
    overrides.type ?? 'task',
    overrides.enabled ?? 1,
    overrides.tenant_id ?? 'default',
    now, now,
  )
}

// The fresh target: the schedules and the tenants this test made are removed, as a new database would not have them.
async function freshTarget() {
  await dbx.run('DELETE FROM schedules')
  for (const id of TENANTS_OF_TEST) await dbx.run('DELETE FROM tenants WHERE id = ?', id)
}

const tenantOf = async (id: string) => ((await dbx.get('SELECT tenant_id FROM schedules WHERE id = ?', id)) as any).tenant_id

beforeEach(() => {
  vi.clearAllMocks()
})

describe('exportFleet -- schedules', () => {
  it('exports every schedules row, forced disabled regardless of the source state', async () => {
    const { exportFleet } = await import('../web/fleet-transfer.js')
    await insertSchedule({ id: 'morning-chain', enabled: 1 })
    await insertSchedule({ id: 'nightly-cleanup', enabled: 0, type: 'command' })

    const result = await exportFleet()
    const fleet = JSON.parse(result.data)
    expect(fleet.schedules).toHaveLength(2)
    expect(fleet.schedules.every((s: any) => s.enabled === 0)).toBe(true)
    expect(fleet.schedules.map((s: any) => s.id).sort()).toEqual(['morning-chain', 'nightly-cleanup'])
  })
})

describe('importFleet -- schedules', () => {
  it('dry-run reports the schedule as new and warns it will land disabled', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await insertSchedule({ id: 'heartbeat-1', type: 'heartbeat' })
    const exported = await exportFleet()

    await freshTarget() // fresh target -- no schedules yet

    const dry = await importFleet(exported.data, { apply: false }) as any
    expect(dry.wouldCreate.schedules).toBe(1)
    expect(dry.warnings.some((w: string) => w.includes('ütemezés'))).toBe(true)
  })

  it('apply inserts the schedule disabled, preserving its other fields', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await insertSchedule({ id: 'heartbeat-1', type: 'heartbeat', schedule: '*/15 * * * *', enabled: 1 })
    const exported = await exportFleet()

    await freshTarget() // fresh target

    const applied = await importFleet(exported.data, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect(applied.imported.schedules).toBe(1)

    const row = await dbx.get('SELECT * FROM schedules WHERE id = ?', 'heartbeat-1') as any
    expect(row).toBeTruthy()
    expect(row.enabled).toBe(0)
    expect(row.agent).toBe('agent-a')
    expect(row.type).toBe('heartbeat')
    expect(row.schedule).toBe('*/15 * * * *')
  })

  it('does not carry the author or the activator of the source instance: a user id is local to one instance', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await insertSchedule({ id: 'authored' })
    await dbx.run("UPDATE schedules SET author_user_id = 7, author_label = 'user-a', activated_by = 'admin-a', activated_at = 1234 WHERE id = 'authored'")
    const exported = await exportFleet()
    // Positive pair: the bundle really holds the source's author, so a NULL on the other side is the import's doing.
    const inBundle = JSON.parse(exported.data).schedules[0]
    expect(inBundle.author_user_id).toBe(7)

    await freshTarget() // fresh target, whose user 7 (if any) is somebody else
    const applied = await importFleet(exported.data, { apply: true }) as any
    expect(applied.imported.schedules).toBe(1)

    const row = await dbx.get('SELECT author_user_id, author_label, activated_by, activated_at FROM schedules WHERE id = ?', 'authored') as any
    expect(row).toEqual({ author_user_id: null, author_label: null, activated_by: null, activated_at: null })
  })

  describe('tenant of an imported schedule', () => {
    async function exportWithTenants() {
      const { exportFleet } = await import('../web/fleet-transfer.js')
      await insertSchedule({ id: 'job-local', tenant_id: 'tenant-known' })
      await insertSchedule({ id: 'job-foreign', tenant_id: 'tenant-elsewhere' })
      await insertSchedule({ id: 'job-default', tenant_id: 'default' })
      // no NULL tenant on PostgreSQL (NOT NULL): the bundle row that has none is written by hand, below
      await insertSchedule({ id: 'job-none', tenant_id: 'default' })
      const exported = await exportFleet()
      const bundle = JSON.parse(exported.data)
      bundle.schedules = bundle.schedules.map((s: any) => (s.id === 'job-none' ? { ...s, tenant_id: null } : s))
      return { data: JSON.stringify(bundle) }
    }

    it('keeps a tenant this machine has, re-homes one it does not have to default (disabled either way)', async () => {
      const { importFleet } = await import('../web/fleet-transfer.js')
      const exported = await exportWithTenants()
      await freshTarget()
      const { createTenant } = await import('../db.js')
      await createTenant('tenant-known', 'Known')

      const applied = await importFleet(exported.data, { apply: true }) as any
      expect(applied.ok).toBe(true)
      expect(await tenantOf('job-local')).toBe('tenant-known')
      // Fix-revert proof: without the validation the foreign id would be stored verbatim.
      expect(await tenantOf('job-foreign')).toBe('default')
      expect(await tenantOf('job-default')).toBe('default')
      expect(await tenantOf('job-none')).toBe('default')
      const enabled = await dbx.get('SELECT COUNT(*) AS c FROM schedules WHERE enabled = 1') as any
      expect(enabled.c).toBe(0)
    })

    it('a tenant that is disabled here counts as missing', async () => {
      const { importFleet } = await import('../web/fleet-transfer.js')
      const exported = await exportWithTenants()
      await freshTarget()
      const { createTenant, updateTenant } = await import('../db.js')
      await createTenant('tenant-known', 'Known')
      await updateTenant('tenant-known', { disabled: true })

      await importFleet(exported.data, { apply: true })
      expect(await tenantOf('job-local')).toBe('default')
    })

    it('the dry run warns how many schedules would be re-homed, and says nothing when none would', async () => {
      const { importFleet } = await import('../web/fleet-transfer.js')
      const exported = await exportWithTenants()
      await freshTarget()
      const { createTenant } = await import('../db.js')
      await createTenant('tenant-known', 'Known')

      const dry = await importFleet(exported.data, { apply: false }) as any
      expect(dry.warnings.filter((w: string) => w.includes('default tenantba kerül'))).toEqual([
        expect.stringContaining('1 ütemezés tenantja nem létezik'),
      ])

      await freshTarget()
      await createTenant('tenant-known', 'Known'); await createTenant('tenant-elsewhere', 'Elsewhere')
      const clean = await importFleet(exported.data, { apply: false }) as any
      expect(clean.warnings.some((w: string) => w.includes('default tenantba kerül'))).toBe(false)
    })
  })

  it('is idempotent on id -- re-applying the same export does not duplicate the row', async () => {
    const { exportFleet, importFleet } = await import('../web/fleet-transfer.js')
    await insertSchedule({ id: 'daily-digest' })
    const exported = await exportFleet()

    await freshTarget()
    await importFleet(exported.data, { apply: true })
    await importFleet(exported.data, { apply: true })

    const rows = await dbx.all('SELECT * FROM schedules WHERE id = ?', 'daily-digest') as any[]
    expect(rows).toHaveLength(1)
  })

  it('skips a malformed schedule row (missing required fields) without failing the whole import', async () => {
    const { importFleet } = await import('../web/fleet-transfer.js')
    const fleetJson = JSON.stringify({
      ...MINIMAL_FLEET_FIELDS,
      schedules: [{ id: 'bad-row' }, { id: 'good-row', schedule: '0 * * * *', agent: 'agent-a', type: 'task', prompt: 'p', description: 'd', enabled: 1, created_at: 1, updated_at: 1 }],
    })
    const applied = await importFleet(fleetJson, { apply: true }) as any
    expect(applied.ok).toBe(true)
    expect(await dbx.get('SELECT * FROM schedules WHERE id = ?', 'bad-row')).toBeUndefined()
    expect(await dbx.get('SELECT * FROM schedules WHERE id = ?', 'good-row')).toBeTruthy()
  })
})
