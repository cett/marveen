// A tenant created from now on gets its starter task without anyone asking: made at creation when an agent can be
// chosen, otherwise when one is enabled for it. Tenants that existed before (no pending marker) and a task an admin
// deleted stay as they are. Real routes + DB + a tmp HOME and store, no persistence mocks.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'
import * as dbMod from '../db.js'
import * as admin from '../web/routes/admin-b2b.js'
import * as pack from '../web/tenant-starter-pack.js'
import { useTestDb } from './helpers/with-test-db.js'

// The schedule files directory comes from HOME and the pending markers from the store directory, both read at
// import time: they are pointed at a temporary directory before the imports run.
const HOME = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const dir = fs.mkdtempSync(path.join((require('node:os') as typeof import('node:os')).tmpdir(), 'starter-auto-'))
  const previous = process.env['HOME']
  process.env['HOME'] = dir
  process.env['MARVEEN_STORE_DIR'] = path.join(dir, 'store')
  return { dir, previous }
})

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'main-agent',
  currentBotName: () => 'Main',
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: vi.fn().mockReturnValue(['solo-one', 'solo-two', 'old-one']),
  isKnownAgent: (n: string) => ['solo-one', 'solo-two', 'old-one'].includes(n),
}))
vi.mock('../web/skill-regen.js', () => ({ regenTenantSkillFilesForAgentChange: vi.fn() }))
vi.mock('../web/mcp-risk-policy.js', () => ({ getHighRiskMcpServersForAgent: () => [] }))
vi.mock('../web/schedule-runner.js', () => ({
  runScheduledTaskNow: vi.fn(),
  loadLastTickMs: vi.fn().mockReturnValue(null),
  computeTickStatus: vi.fn(),
}))

useTestDb()

beforeEach(async () => {
  // Each test gets a fresh database, so the task files and pending markers of the previous one go too.
  rmSync(join(HOME.dir, '.claude'), { recursive: true, force: true })
  rmSync(join(HOME.dir, 'store'), { recursive: true, force: true })
  mkdirSync(join(HOME.dir, 'store'), { recursive: true })
  // A tenant that existed before this feature: it has an agent and no marker.
  await dbMod.createTenant('old', 'Old')
  await dbMod.setTenantAgentAvailability('old', 'old-one', true)
})

afterAll(() => {
  if (HOME.previous === undefined) delete process.env['HOME']; else process.env['HOME'] = HOME.previous
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(HOME.dir, { recursive: true, force: true })
})

async function request(method: string, path: string, body: object) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, headers: {} as Record<string, string> })
  const out: { status: number } = { status: 200 }
  const res = { writeHead(s: number) { out.status = s }, setHeader() {}, end() {} }
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req, res, path: url.pathname, method, url, role: 'admin', tenantId: null, auth: { kind: 'session', user: 'root' } } as unknown as RouteContext
  await admin.tryHandleAdminB2b(ctx)
  return out
}
const createTenant = (id: string) => request('POST', '/api/admin/tenants', { id, display_name: id.toUpperCase() })
const setAvailability = (tenant: string, agent: string, enabled: boolean) =>
  request('PUT', '/api/admin/agent-availability', { tenant_id: tenant, agent_id: agent, enabled })
const starter = async (tenant: string) => dbMod.getScheduleFromDb(`${tenant}-starter-daily-summary`)
const marker = (tenant: string) => pack.starterPackIsPending(tenant)

describe('starter task for a new tenant', () => {
  it('a tenant created without an agent has no task yet and is marked pending', async () => {
    expect((await createTenant('fresh')).status).toBe(201)
    expect(await starter('fresh')).toBeUndefined()
    expect(marker('fresh')).toBe(true)
  })

  it('the first usable agent that is enabled brings the draft + disabled task, and the marker goes', async () => {
    await createTenant('fresh')
    // A second tenant that is also waiting: the change below is not about it.
    await createTenant('other')
    expect((await setAvailability('fresh', 'solo-one', true)).status).toBe(200)
    expect(await starter('fresh')).toMatchObject({ tenant_id: 'fresh', agent: 'solo-one', status: 'draft', enabled: 0, type: 'task' })
    expect(marker('fresh')).toBe(false)
    expect(await starter('other')).toBeUndefined()
    expect(marker('other')).toBe(true)
  })

  it('a task an admin deleted afterwards is not brought back by a later availability change', async () => {
    await createTenant('fresh')
    await setAvailability('fresh', 'solo-one', true)
    expect(await starter('fresh')).toBeDefined()
    await dbMod.deleteSchedule('fresh-starter-daily-summary')
    // The first success settled the marker: the deleted task is not brought back by the next change.
    await setAvailability('fresh', 'solo-two', true)
    expect(await starter('fresh')).toBeUndefined()
  })

  it('does not decide between two agents enabled before any task existed: it waits', async () => {
    await createTenant('duo')
    await dbMod.setTenantAgentAvailability('duo', 'solo-one', true)
    await dbMod.setTenantAgentAvailability('duo', 'solo-two', true)
    await setAvailability('duo', 'solo-one', true)
    expect(await starter('duo')).toBeUndefined()
    expect(marker('duo')).toBe(true)
  })

  it('a tenant from before (no marker) is never given a task by an availability change', async () => {
    expect(marker('old')).toBe(false)
    await setAvailability('old', 'old-one', true)
    expect(await starter('old')).toBeUndefined()
  })

  it('a refused availability change creates nothing and keeps the tenant pending', async () => {
    await createTenant('fresh')
    const r = await request('PUT', '/api/admin/agent-availability', { tenant_id: 'fresh', agent_id: 'no-such-agent', enabled: true })
    expect(r.status).not.toBe(200)
    expect(await starter('fresh')).toBeUndefined()
    expect(marker('fresh')).toBe(true)
  })
})
