// Every schedule belongs to a tenant: the tenant sources of POST /api/schedules,
// the (tenant, agent) pair rule at creation, and the file mirror / reseed path never producing a
// tenant-less task. Real route + DB + a tmp HOME, no persistence mocks.
//
// Fleet: main-agent (fleet main), shared-agent (enabled in default AND tenant-b), tenant-agent
// (main agent of tenant-b), fleet-agent (enabled nowhere -> default).
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RouteContext } from '../web/routes/types.js'

// HOME and MARVEEN_STORE_DIR are read when the modules load (the store dir, the scheduled-tasks dir), so they point
// into a temp directory before any import of the code under test runs.
const { tmp, prevHome, prevStore } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('node:fs')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('node:os')
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path')
  const tmp: string = mkdtempSync(join(tmpdir(), 'sched-tenant-create-'))
  const prevHome = process.env['HOME']
  const prevStore = process.env['MARVEEN_STORE_DIR']
  process.env['HOME'] = tmp
  process.env['MARVEEN_STORE_DIR'] = join(tmp, 'store')
  return { tmp, prevHome, prevStore }
})

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  MAIN_AGENT_ID: 'main-agent',
  currentBotName: () => 'Main',
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: vi.fn().mockReturnValue(['shared-agent', 'tenant-agent', 'fleet-agent']),
}))
vi.mock('../web/schedule-runner.js', () => ({
  runScheduledTaskNow: vi.fn(),
  loadLastTickMs: vi.fn().mockReturnValue(null),
  computeTickStatus: vi.fn(),
}))

import * as dbMod from '../db.js'
import * as route from '../web/routes/schedules.js'
import * as io from '../web/scheduled-tasks-io.js'
import { resetReviewNotifyThrottle } from '../web/schedule-review-effects.js'
import { useTestDb } from './helpers/with-test-db.js'

const { dbx } = useTestDb()

type Caller = 'human' | 'agent-token' | { tenant: string } | { fleetAgent: string; tenantId?: string | null }

beforeEach(async () => {
  // a clean disk for every test, as a clean database: nothing a write mirrored to files survives into the next one
  for (const dir of ['.claude', 'store']) rmSync(join(tmp, dir), { recursive: true, force: true })
  resetReviewNotifyThrottle()
  delete process.env['TENANT_CONTEXT_MAX_AGE_SECONDS']

  await dbMod.createTenant('tenant-b', 'Tenant B')
  await dbMod.updateTenant('tenant-b', { main_agent_id: 'tenant-agent' })
  await dbMod.setTenantAgentAvailability('tenant-b', 'tenant-agent', true)
  await dbMod.setTenantAgentAvailability('tenant-b', 'shared-agent', true)
  await dbMod.setTenantAgentAvailability('default', 'shared-agent', true)
})

afterAll(() => {
  if (prevHome === undefined) delete process.env['HOME']; else process.env['HOME'] = prevHome
  if (prevStore === undefined) delete process.env['MARVEEN_STORE_DIR']; else process.env['MARVEEN_STORE_DIR'] = prevStore
  rmSync(tmp, { recursive: true, force: true })
})

async function call(method: string, path: string, body?: object, caller: Caller = 'human', headers: Record<string, string> = {}) {
  const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
  // a real stream, as http.IncomingMessage is: the body stays buffered until the route listens, which is after its
  // database lookups
  const req = Readable.from(buf.length ? [buf] : []) as unknown as Readable & { method: string; headers: Record<string, string> }
  req.method = method
  req.headers = headers
  const out: { status: number; body: unknown } = { status: 200, body: {} }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      try { out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf-8') : b) } catch { /* ignore */ }
    },
  }
  const url = new URL(`http://localhost:3420${path}`)
  const principal = typeof caller === 'string'
    ? { role: 'admin', tenantId: null, auth: { kind: caller === 'human' ? 'session' : 'token' } }
    : 'fleetAgent' in caller
      ? { role: 'fleet_agent', tenantId: caller.tenantId ?? null, tokenAgentId: caller.fleetAgent, auth: { kind: 'token' } }
      : { role: 'agent', tenantId: caller.tenant, auth: { kind: 'token' } }
  const ctx = { req, res, path: url.pathname, method, url, ...principal } as unknown as RouteContext
  await route.tryHandleSchedules(ctx)
  return out as { status: number; body: Record<string, unknown> }
}

const base = { description: 'd', prompt: 'p', schedule: '0 9 * * *', enabled: true, skip_if_busy: false, force_send: false }
const create = (name: string, extra: object = {}) => ({ name, prompt: 'p', schedule: '0 9 * * *', ...extra })
const tenantOf = async (name: string) => (await dbMod.getScheduleFromDb(name))?.tenant_id
const setContext = (agent: string, tenant: string, status: string, ageSeconds = 0) =>
  dbx.run(`INSERT INTO agent_tenant_context (agent_id, tenant_id, status, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (agent_id) DO UPDATE SET tenant_id = excluded.tenant_id, status = excluded.status, updated_at = excluded.updated_at`,
    agent, tenant, status, Math.floor(Date.now() / 1000) - ageSeconds)

describe('a stored NULL tenant (before the migration) reads as the default tenant', () => {
  it('rowToTask, the default tenant list and the item routes all agree', async () => {
    await dbMod.upsertSchedule('legacy', { ...base, agent: 'main-agent', type: 'task', tenant_id: null, status: 'live' })
    await dbMod.upsertSchedule('other-tenant', { ...base, agent: 'tenant-agent', type: 'task', tenant_id: 'tenant-b', status: 'live' })
    expect(io.rowToTask((await dbMod.getScheduleFromDb('legacy'))!).tenantId).toBe('default')
    expect((await dbMod.listSchedulesFromDb({ tenantId: 'default' })).map(r => r.id)).toEqual(['legacy'])
    expect((await dbMod.listSchedulesFromDb({ tenantId: 'tenant-b' })).map(r => r.id)).toEqual(['other-tenant'])
    // The default tenant's tasks are written by admins only; a tenant caller sees them as not found.
    expect((await call('PUT', '/api/schedules/legacy', { description: 'x' }, 'human')).status).toBe(200)
    expect((await call('PUT', '/api/schedules/legacy', { description: 'x' }, { tenant: 'default' })).status).toBe(403)
    expect((await call('PUT', '/api/schedules/legacy', { description: 'y' }, { tenant: 'tenant-b' })).status).toBe(404)
  })

  it('any write, even a toggle, stores the tenant as default instead of NULL', async () => {
    await dbMod.upsertSchedule('legacy', { ...base, agent: 'main-agent', type: 'task', tenant_id: null, status: 'live' })
    await io.writeScheduledTask('legacy', { enabled: false })
    expect(await tenantOf('legacy')).toBe('default')
    // and an explicit null cannot un-tenant a task either
    await io.writeScheduledTask('legacy', { tenantId: null })
    expect(await tenantOf('legacy')).toBe('default')
  })

  it('the list endpoint exposes each task\'s tenant', async () => {
    await dbMod.upsertSchedule('t1', { ...base, agent: 'tenant-agent', type: 'task', tenant_id: 'tenant-b' })
    const out = await call('GET', '/api/schedules')
    expect((out.body as unknown as { name: string; tenantId: string }[]).find(r => r.name === 't1')?.tenantId).toBe('tenant-b')
  })
})

describe('POST: which tenant owns the task', () => {
  it('1. an admin names the tenant (human or token)', async () => {
    expect((await call('POST', '/api/schedules', create('p1', { tenant_id: 'tenant-b', agent: 'tenant-agent' }), 'human')).status).toBe(200)
    expect(await tenantOf('p1')).toBe('tenant-b')
    expect((await call('POST', '/api/schedules', create('p2', { tenant_id: 'tenant-b', agent: 'shared-agent' }), 'agent-token')).status).toBe(200)
    expect(await tenantOf('p2')).toBe('tenant-b')
  })

  it('2. a non-admin caller always gets its own tenant, whatever it sends', async () => {
    const out = await call('POST', '/api/schedules', create('p3', { tenant_id: 'default', agent: 'tenant-agent' }), { tenant: 'tenant-b' })
    expect(out.status).toBe(200)
    expect(await tenantOf('p3')).toBe('tenant-b')
  })

  it('4. a human who names none gets the default tenant, never NULL', async () => {
    expect((await call('POST', '/api/schedules', create('p4'), 'human')).status).toBe(200)
    expect(await tenantOf('p4')).toBe('default')
  })

  describe('3. an agent on the shared token (X-Agent-Id) gets the tenant of the request it is serving', () => {
    const post = (name: string, agentId: string | null, extra: object = {}) =>
      call('POST', '/api/schedules', create(name, extra), 'agent-token', agentId ? { 'x-agent-id': agentId } : {})

    it('a bound context: that tenant', async () => {
      await setContext('shared-agent', 'tenant-b', 'bound')
      const out = await post('s1', 'shared-agent', { agent: 'shared-agent' })
      expect(out.status).toBe(200)
      expect(out.body).toMatchObject({ status: 'draft' })
      expect(await tenantOf('s1')).toBe('tenant-b')
    })

    it('a default context (a request from the local operator): the default tenant', async () => {
      await setContext('shared-agent', 'default', 'default')
      expect((await post('s2', 'shared-agent', { agent: 'shared-agent' })).status).toBe(200)
      expect(await tenantOf('s2')).toBe('default')
    })

    it.each([
      ['no context at all', () => undefined],
      ['an unknown context', () => setContext('shared-agent', '', 'unknown')],
      ['a conflicting context', () => setContext('shared-agent', '', 'conflict')],
      ['a stale context', () => setContext('shared-agent', 'tenant-b', 'bound', 13 * 3600)],
      ['a bound tenant the agent no longer serves (and it still serves two others)', async () => {
        await dbMod.createTenant('tenant-c', 'Tenant C')
        await dbMod.setTenantAgentAvailability('tenant-c', 'shared-agent', true)
        await dbMod.setTenantAgentAvailability('tenant-b', 'shared-agent', false)
        await setContext('shared-agent', 'tenant-b', 'bound')
      }],
    ])('a shared agent with %s: 400 tenant_required, nothing is written', async (_label, arrange) => {
      await arrange()
      const out = await post('s3', 'shared-agent', { agent: 'shared-agent' })
      expect(out.status).toBe(400)
      expect(out.body).toMatchObject({ error: 'tenant_required', field: 'tenant_id' })
      expect(await dbMod.getScheduleFromDb('s3')).toBeUndefined()
    })

    it('a single-tenant agent without context falls back to its own tenant', async () => {
      const out = await post('s4', 'tenant-agent', { agent: 'tenant-agent' })
      expect(out.status).toBe(200)
      expect(await tenantOf('s4')).toBe('tenant-b')
      expect((await post('s5', 'fleet-agent', { agent: 'fleet-agent' })).status).toBe(200)
      expect(await tenantOf('s5')).toBe('default')
    })

    it('an explicit tenant_id wins over the claimed agent\'s context', async () => {
      await setContext('shared-agent', 'tenant-b', 'bound')
      expect((await post('s6', 'shared-agent', { agent: 'shared-agent', tenant_id: 'default' })).status).toBe(200)
      expect(await tenantOf('s6')).toBe('default')
    })

    it('the token with no X-Agent-Id and no tenant_id is refused, not filed under a guess', async () => {
      const out = await post('s7', null)
      expect(out.status).toBe(400)
      expect(out.body).toMatchObject({ error: 'tenant_required' })
      expect(await dbMod.getScheduleFromDb('s7')).toBeUndefined()
    })
  })
})

describe('POST: the (tenant, agent) pair', () => {
  const rejected = async (extra: object, field: string) => {
    const out = await call('POST', '/api/schedules', create('x1', extra), 'human')
    expect(out.status).toBe(400)
    expect(out.body).toMatchObject({ field })
    expect(await dbMod.getScheduleFromDb('x1')).toBeUndefined()
    return out
  }

  it('refuses an agent that does not serve the tenant', async () => {
    await rejected({ tenant_id: 'tenant-b', agent: 'fleet-agent' }, 'agent')
    await rejected({ tenant_id: 'default', agent: 'tenant-agent' }, 'agent')
  })

  it('refuses the fleet main agent, and "all", on a non-default tenant', async () => {
    await rejected({ tenant_id: 'tenant-b', agent: 'main-agent' }, 'agent')
    await rejected({ tenant_id: 'tenant-b', agent: 'all' }, 'agent')
  })

  it('refuses an unknown agent', async () => {
    await rejected({ agent: 'nobody' }, 'agent')
  })

  it('a non-default tenant needs an agent named (the fleet main agent is not a default there)', async () => {
    const out = await rejected({ tenant_id: 'tenant-b' }, 'agent')
    expect(out.body).toMatchObject({ error: 'required' })
  })

  it('refuses an unknown or disabled tenant', async () => {
    await rejected({ tenant_id: 'nope', agent: 'shared-agent' }, 'tenant_id')
    await dbMod.updateTenant('tenant-b', { disabled: true })
    await rejected({ tenant_id: 'tenant-b', agent: 'tenant-agent' }, 'tenant_id')
  })

  it('accepts a shared agent on both tenants, and "all" and the main agent on the default tenant', async () => {
    for (const [name, extra] of [
      ['ok1', { tenant_id: 'tenant-b', agent: 'shared-agent' }],
      ['ok2', { tenant_id: 'default', agent: 'shared-agent' }],
      ['ok3', { tenant_id: 'default', agent: 'all' }],
      ['ok4', {}],
    ] as const) {
      expect((await call('POST', '/api/schedules', create(name, extra), 'human')).status).toBe(200)
    }
    expect(await dbMod.getScheduleFromDb('ok4')).toMatchObject({ agent: 'main-agent', tenant_id: 'default' })
  })

  describe('a fleet_agent token that names no agent acts as itself, not the fleet main agent', () => {
    it('is still refused on the default tenant (only an admin may write it, regardless of agent)', async () => {
      const out = await call('POST', '/api/schedules', create('fa1'), { fleetAgent: 'shared-agent' })
      expect(out.status).toBe(403)
      expect(await dbMod.getScheduleFromDb('fa1')).toBeUndefined()
    })

    it('on a non-default tenant it serves (previously 400 required, since the route fell back to "")', async () => {
      const out = await call('POST', '/api/schedules', create('fa2'), { fleetAgent: 'tenant-agent', tenantId: 'tenant-b' })
      expect(out.status).toBe(200)
      expect(await dbMod.getScheduleFromDb('fa2')).toMatchObject({ agent: 'tenant-agent', tenant_id: 'tenant-b' })
    })

    it('an explicit agent still wins over the token identity', async () => {
      const out = await call('POST', '/api/schedules', create('fa3', { agent: 'shared-agent' }), { fleetAgent: 'shared-agent', tenantId: 'tenant-b' })
      expect(out.status).toBe(200)
      expect(await dbMod.getScheduleFromDb('fa3')).toMatchObject({ agent: 'shared-agent', tenant_id: 'tenant-b' })
    })

    it('a fleet agent defaulting to itself is still rejected on a tenant it does not serve', async () => {
      await dbMod.createTenant('tenant-c', 'Tenant C')
      await dbMod.setTenantAgentAvailability('tenant-c', 'shared-agent', true)
      // tenant-agent serves only tenant-b; bound here to tenant-c, where it defaults to itself
      // but scheduleAgentServesTenant still rejects it -- the fix only changes the DEFAULT, not
      // the agent/tenant pairing check that runs after it.
      const out = await call('POST', '/api/schedules', create('fa4'), { fleetAgent: 'tenant-agent', tenantId: 'tenant-c' })
      expect(out.status).toBe(400)
      expect(out.body).toMatchObject({ field: 'agent' })
      expect(await dbMod.getScheduleFromDb('fa4')).toBeUndefined()
    })
  })
})

describe('file mirror and reseed never produce a tenant-less task', () => {
  const cfgPath = (name: string) => join(tmp, '.claude', 'scheduled-tasks', name, 'task-config.json')

  it('the mirror records the tenant and reads it back', async () => {
    await call('POST', '/api/schedules', create('m1', { tenant_id: 'tenant-b', agent: 'tenant-agent' }), 'human')
    expect(JSON.parse(readFileSync(cfgPath('m1'), 'utf-8'))).toMatchObject({ tenantId: 'tenant-b', agent: 'tenant-agent' })
    expect(io.readScheduledTask('m1')?.tenantId).toBe('tenant-b')
    await call('POST', '/api/schedules', create('m2'), 'human')
    expect(JSON.parse(readFileSync(cfgPath('m2'), 'utf-8'))).toMatchObject({ tenantId: 'default' })
  })

  it('an empty table reseeded from the files keeps each task\'s tenant and defaults the rest', async () => {
    const put = (name: string, cfg: object) => {
      mkdirSync(join(tmp, '.claude', 'scheduled-tasks', name), { recursive: true })
      writeFileSync(cfgPath(name), JSON.stringify({ schedule: '0 9 * * *', agent: 'main-agent', enabled: true, type: 'command', command: 'true', ...cfg }))
    }
    put('f-named', { tenantId: 'tenant-b', agent: 'tenant-agent' })
    put('f-plain', {})      // a seed task-config without tenantId
    put('f-blank', { tenantId: '  ' })
    expect(await io.seedSchedulesFromFilesIfEmpty()).toBe(3)
    expect(await tenantOf('f-named')).toBe('tenant-b')
    expect(await tenantOf('f-plain')).toBe('default')
    expect(await tenantOf('f-blank')).toBe('default')
  })
})
