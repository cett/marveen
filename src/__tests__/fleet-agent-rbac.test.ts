// The fleet_agent role and its plumbing permissions: who holds what, and the wiring in web.ts that the
// request tests of fleet-agent-tokens.test.ts cannot see (they chain the gate pieces by hand).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ALL_PERMISSIONS, ALL_ROLES, FLEET_AGENT_PERMISSIONS, ENDPOINT_PERMISSION_TABLE, hasPermission,
  resolveRequiredPermission, type Permission, type Role,
} from '../web/rbac.js'
import { normalizePath } from '../web/routes/versioning.js'

const HUMAN_NON_ADMIN: Role[] = ['agent', 'read_only', 'viewer']

describe('the fleet_agent role', () => {
  it('is not a role a dashboard user can hold: ALL_ROLES (the Users tab and its mirrors) is the four user roles', () => {
    expect([...ALL_ROLES]).toEqual(['admin', 'agent', 'read_only', 'viewer'])
    expect(ALL_ROLES).not.toContain('fleet_agent')
  })

  it('holds no admin:all, no agents:write and no federation permission', () => {
    for (const p of ['admin:all', 'agents:write', 'federation:read', 'federation:write'] as Permission[]) {
      expect(hasPermission('fleet_agent', p), p).toBe(false)
    }
  })

  it('holds every plumbing permission; so does admin; no tenant-user role does', () => {
    for (const p of FLEET_AGENT_PERMISSIONS) {
      expect(hasPermission('fleet_agent', p), `fleet_agent ${p}`).toBe(true)
      expect(hasPermission('admin', p), `admin ${p}`).toBe(true)
      for (const r of HUMAN_NON_ADMIN) expect(hasPermission(r, p), `${r} ${p}`).toBe(false)
    }
  })

  it('keeps the plumbing permissions out of ALL_PERMISSIONS (the dashboard matrix mirrors that list)', () => {
    for (const p of FLEET_AGENT_PERMISSIONS) expect((ALL_PERMISSIONS as readonly string[]).includes(p), p).toBe(false)
  })

  it('every permission a table row names is a known permission, and every plumbing permission has a row', () => {
    const known = new Set<string>([...ALL_PERMISSIONS, ...FLEET_AGENT_PERMISSIONS])
    const used = new Set<string>(ENDPOINT_PERMISSION_TABLE.map(e => e.permission))
    // approvals:consume lives in the regex table (it must sit ahead of the approvals:write prefix rows).
    const viaRegex = resolveRequiredPermission('POST', '/api/approvals/claim')
    if (viaRegex) used.add(viaRegex)
    for (const p of used) expect(known.has(p), p).toBe(true)
    for (const p of FLEET_AGENT_PERMISSIONS) expect(used.has(p), `no endpoint row for ${p}`).toBe(true)
  })

  it('adds nothing for a tenant user: the plumbing paths stay admin-only for them', () => {
    const paths: [string, string][] = [
      ['GET', '/api/conversation-ledger/x/recent'], ['POST', '/api/conversation-ledger'], ['PUT', '/api/agent-state/x/k'],
      ['POST', '/api/daily-log'], ['POST', '/api/hook-audit'], ['GET', '/api/artifacts'], ['PUT', '/api/skills/sql/x'],
      ['GET', '/api/autonomy'], ['GET', '/api/egress-allowlist'],
    ]
    for (const [m, p] of paths) {
      const need = resolveRequiredPermission(m, p)
      expect(need, `${m} ${p}`).not.toBeNull()
      for (const r of HUMAN_NON_ADMIN) expect(hasPermission(r, need!), `${r} ${m} ${p}`).toBe(false)
    }
  })

  it('keeps the listing and admin sub-resources admin-only', () => {
    for (const [m, p] of [['GET', '/api/hook-audit'], ['POST', '/api/hook-audit/prune'], ['GET', '/api/skills/sql/x/access'], ['PUT', '/api/skills/sql/x/access/t'], ['DELETE', '/api/skills/sql/x/access/t']] as const) {
      expect(resolveRequiredPermission(m, p) ?? 'admin:all', `${m} ${p}`).toBe('admin:all')
    }
  })

  it('pins the endpoints a fleet agent token is refused on, and the ones it needs', () => {
    const may = (m: string, p: string): boolean => {
      const need = resolveRequiredPermission(m, p)
      return need !== null && hasPermission('fleet_agent', need)
    }
    for (const [m, p] of [
      ['POST', '/api/agents/x/restart'], ['POST', '/api/agents/x/start'], ['POST', '/api/agents/x/stop'],
      ['GET', '/api/vault'], ['GET', '/api/messages'], ['PATCH', '/api/blackboard/abc'],
      ['POST', '/api/schedules/x/activate'], ['GET', '/api/schedules/tick-status'], ['GET', '/api/agents/x/export'],
    ] as const) expect(may(m, p), `${m} ${p}`).toBe(false)
    for (const [m, p] of [
      ['GET', '/api/memories'], ['POST', '/api/daily-log'], ['POST', '/api/messages'], ['POST', '/api/kanban'],
      ['GET', '/api/blackboard'], ['GET', '/api/agents'], ['GET', '/api/autonomy'], ['POST', '/api/approvals'],
      ['POST', '/api/voice/tts'], ['PUT', '/api/agent-state/a/k'], ['POST', '/api/artifacts'], ['GET', '/api/schedules'],
    ] as const) expect(may(m, p), `${m} ${p}`).toBe(true)
  })

  // The skills/sql rows are prefix rows. The file-based routes (/api/skills/<name>, with ?agent= for any agent's
  // directory) must not fall under them: a name that starts with 'sql', or 'sql%2F..%2F<name>', did.
  it('gives the skills/sql permissions to that segment only, not to a skill name that starts with sql', () => {
    // as web.ts sees it: url.pathname keeps the percent-encoding, the version prefix is normalised away
    const gatePath = (p: string): string => normalizePath(new URL(`http://localhost${p}`).pathname).path
    for (const raw of ['/api/skills/sqlnotes', '/api/skills/sql%2F..%2Fnotes', '/api/v1/skills/sqlnotes', '/api/skills/sqlnotes/assign', '/api/skills/sql%2F..%2Fnotes/assign']) {
      for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
        expect(resolveRequiredPermission(m, gatePath(raw)), `${m} ${raw}`).toBe('admin:all')
      }
    }
    // a skill named exactly 'sql': the file-based PUT and assign routes match these two paths
    for (const [m, raw] of [['PUT', '/api/skills/sql'], ['PUT', '/api/v1/skills/sql'], ['POST', '/api/skills/sql/assign'], ['POST', '/api/v1/skills/sql/assign']] as const) {
      expect(resolveRequiredPermission(m, gatePath(raw)), `${m} ${raw}`).toBe('admin:all')
    }
    // the SQL skill routes keep their rows
    for (const [m, raw, need] of [
      ['GET', '/api/skills/sql', 'skills:read'], ['POST', '/api/skills/sql', 'skills:write'],
      ['GET', '/api/skills/sql/x', 'skills:read'], ['PUT', '/api/skills/sql/x', 'skills:write'],
      ['DELETE', '/api/v1/skills/sql/agent%2Fa%2Fx', 'skills:write'], ['PUT', '/api/skills/sql/x/files/a.md', 'skills:write'],
    ] as const) {
      expect(resolveRequiredPermission(m, gatePath(raw)), `${m} ${raw}`).toBe(need)
    }
  })
})

describe('web.ts wiring', () => {
  const WEB_SRC = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')

  it('refuses a token with no tenant context before the RBAC gate runs (so it holds in shadow mode)', () => {
    const refusal = WEB_SRC.indexOf('auth.tenantContextMissing')
    const gate = WEB_SRC.indexOf('runRbacGate(auth')
    expect(refusal).toBeGreaterThan(-1)
    expect(gate).toBeGreaterThan(refusal)
  })

  it('hands the token agent to the routes and lets it override the self-reported header for a fleet_agent', () => {
    expect(WEB_SRC).toMatch(/tokenAgentId = auth\.kind === 'token' \? auth\.agentId : undefined/)
    expect(WEB_SRC).toMatch(/role === 'fleet_agent' && tokenAgentId \? tokenAgentId : resolveAgentIdHeader\(req\)/)
    // and the route context carries the "may this open stream go on" question (auth-gate.ts, streamStillAllowed)
    expect(WEB_SRC).toMatch(/agentId, tokenAgentId, stillAuthorized: \(\) => streamStillAllowed\(req, auth\) \}/)
  })
})
