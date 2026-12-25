// A failing starter-task reconcile must not fail PUT /api/admin/agent-availability.
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Readable } from 'node:stream'
import { rmSync } from 'node:fs'
import type { RouteContext } from '../web/routes/types.js'
import * as dbMod from '../db.js'
import * as admin from '../web/routes/admin-b2b.js'
import { useTestDb } from './helpers/with-test-db.js'

const HOME = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const dir = fs.mkdtempSync(path.join((require('node:os') as typeof import('node:os')).tmpdir(), 'starter-hook-'))
  const previous = process.env['HOME']
  process.env['HOME'] = dir
  process.env['MARVEEN_STORE_DIR'] = path.join(dir, 'store')
  return { dir, previous }
})

const reconcile = vi.hoisted(() => vi.fn(() => { throw new Error('reconcile exploded') }))
vi.mock('../web/tenant-starter-pack.js', () => ({
  reconcileStarterPack: reconcile,
  createStarterPack: vi.fn(),
  describeStarterPack: vi.fn(),
  autoCreateStarterPack: vi.fn(),
  markStarterPackPending: vi.fn(),
}))
vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  isKnownAgent: (n: string) => n === 'beta-one',
}))
vi.mock('../web/skill-regen.js', () => ({ regenTenantSkillFilesForAgentChange: vi.fn() }))
vi.mock('../web/mcp-risk-policy.js', () => ({ getHighRiskMcpServersForAgent: () => [] }))

useTestDb()

afterAll(() => {
  if (HOME.previous === undefined) delete process.env['HOME']; else process.env['HOME'] = HOME.previous
  delete process.env['MARVEEN_STORE_DIR']
  rmSync(HOME.dir, { recursive: true, force: true })
})

describe('availability PUT with a failing reconcile', () => {
  it('still answers 200 and keeps the availability change', async () => {
    await dbMod.createTenant('solo', 'Solo')

    const buf = Buffer.from(JSON.stringify({ tenant_id: 'solo', agent_id: 'beta-one', enabled: true }))
    const req = Object.assign(Readable.from([buf]), { method: 'PUT', headers: {} as Record<string, string> })
    let status = 0
    const res = { writeHead(s: number) { status = s }, setHeader() {}, end() {} }
    const url = new URL('http://localhost:3420/api/admin/agent-availability')
    const ctx = { req, res, path: url.pathname, method: 'PUT', url, role: 'admin', tenantId: null, auth: { kind: 'session', user: 'root' } } as unknown as RouteContext
    await admin.tryHandleAdminB2b(ctx)

    expect(reconcile).toHaveBeenCalled()
    expect(status).toBe(200)
    expect(await dbMod.isTenantAgentEnabled('solo', 'beta-one')).toBe(true)
  })
})
