// tenant_id on the telemetry and journal tables: the write-site tenant resolution, every TS writer, the
// label tenant rules and the rollup split. Real database (a throwaway one).

import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../web/vault.js', () => ({ purgeSecretsForTenant: vi.fn().mockReturnValue(0) }))

import {
  createTenant, updateTenant, setTenantAgentAvailability, runAs, upsertOtelSpan, appendDailyLog, appendTaskRun, pruneTaskRuns, createBackgroundTaskAtomic, logSkillUsage, insertHookAuditLog, logStoreFileEvent, writeAgentAuditLog, writeAdminAuditLog, pruneTokenUsage, createLabel, listLabels, getMonthlyTokenSpend, dbx,
} from '../db.js'
import { resolveWriteTenant } from '../db/write-tenant.js'
import { useTestDb, seedDbx } from './helpers/with-test-db.js'

useTestDb()

// Fixtures a tenant context would be refused (several tenants at once) go in as the database owner.
const seed = (sql: string, ...params: unknown[]) => seedDbx(dbx).run(sql, ...params)

// Rows in the order they were written: the identity column, or the column named.
const tenantsOf = async (table: string, where = '1=1', orderBy = 'id'): Promise<(string | null)[]> =>
  ((await dbx.all(`SELECT tenant_id FROM ${table} WHERE ${where} ORDER BY ${orderBy}`)) as { tenant_id: string | null }[]).map(r => r.tenant_id)

describe('resolveWriteTenant', () => {
  beforeEach(async () => {
    await createTenant('acme', 'Acme')
    await createTenant('beta', 'Beta')
    await setTenantAgentAvailability('acme', 'solo', true)
    await setTenantAgentAvailability('acme', 'shared', true)
    await setTenantAgentAvailability('beta', 'shared', true)
  })

  const setContext = async (agent: string, tenant: string, status = 'bound', ageSeconds = 0) =>
    seed(`INSERT INTO agent_tenant_context (agent_id, tenant_id, status, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (agent_id) DO UPDATE SET tenant_id = excluded.tenant_id, status = excluded.status, updated_at = excluded.updated_at`, agent, tenant, status, Math.floor(Date.now() / 1000) - ageSeconds)

  it('is NULL for no agent', async () => {
    expect(await resolveWriteTenant(null)).toBeNull()
    expect(await resolveWriteTenant('')).toBeNull()
  })

  it('is the one tenant a single-tenant agent serves, default for an agent that serves none', async () => {
    expect(await resolveWriteTenant('solo')).toBe('acme')
    expect(await resolveWriteTenant('fleet-internal')).toBe('default')
  })

  it('counts the tenant an agent coordinates', async () => {
    await updateTenant('beta', { main_agent_id: 'boss' })
    expect(await resolveWriteTenant('boss')).toBe('beta')
    await setTenantAgentAvailability('acme', 'boss', true)
    expect(await resolveWriteTenant('boss')).toBeNull()
  })

  it('is NULL for a shared agent without a fresh context, never default', async () => {
    expect(await resolveWriteTenant('shared')).toBeNull()
    await setContext('shared', 'beta', 'bound', 999_999)
    expect(await resolveWriteTenant('shared')).toBeNull()
    await setContext('shared', '', 'unknown')
    expect(await resolveWriteTenant('shared')).toBeNull()
  })

  it('takes the fresh context of a shared agent, and only for a tenant it still serves', async () => {
    await setContext('shared', 'beta')
    expect(await resolveWriteTenant('shared')).toBe('beta')
    await setContext('shared', 'initech')
    expect(await resolveWriteTenant('shared')).toBeNull()
  })

  it('lets a fresh context win over the single served tenant', async () => {
    await setContext('solo', 'default', 'default')
    expect(await resolveWriteTenant('solo')).toBe('default')
  })
})

describe('the writers stamp the tenant', () => {
  beforeEach(async () => {
    await createTenant('acme', 'Acme')
    await createTenant('beta', 'Beta')
    await setTenantAgentAvailability('acme', 'solo', true)
    await setTenantAgentAvailability('acme', 'shared', true)
    await setTenantAgentAvailability('beta', 'shared', true)
    await seed("INSERT INTO agent_tenant_context (agent_id, tenant_id, status, updated_at) VALUES ('shared', 'beta', 'bound', ?)", Math.floor(Date.now() / 1000))
  })

  it('otel_spans: the first stamp survives the upsert that closes the span', async () => {
    await upsertOtelSpan({ trace_id: 't', span_id: '1', agent_id: 'solo', operation: 'op', start_ms: 1, parent_span_id: null, attributes: null })
    await upsertOtelSpan({ trace_id: 't', span_id: '2', agent_id: 'shared', operation: 'op', start_ms: 1, parent_span_id: null, attributes: null })
    await seed("UPDATE agent_tenant_context SET tenant_id = 'acme' WHERE agent_id = 'shared'")
    await upsertOtelSpan({ trace_id: 't', span_id: '2', agent_id: 'shared', operation: 'op', start_ms: 1, parent_span_id: null, attributes: null, end_ms: 2, status: 'ok' })
    expect(await tenantsOf('otel_spans', "span_id IN ('1','2')", 'span_id')).toEqual(['acme', 'beta'])
  })

  it('daily_logs, background_tasks, skill_usage', async () => {
    await appendDailyLog('solo', 'a')
    await appendDailyLog('shared', 'b')
    expect(await tenantsOf('daily_logs')).toEqual(['acme', 'beta'])
    await createBackgroundTaskAtomic('b1', 'shared', 'p', 'tmux', 5)
    expect(await tenantsOf('background_tasks')).toEqual(['beta'])
    await logSkillUsage('solo', 'sk', 'tool_call', 's1')
    await logSkillUsage('shared', 'sk', 'tool_call', 's2')
    expect(await tenantsOf('skill_usage')).toEqual(['acme', 'beta'])
  })

  it('task_runs: the schedule decides, the agent only when there is no such schedule', async () => {
    await seed("INSERT INTO schedules (id, schedule, agent, tenant_id) VALUES ('nightly', '0 3 * * *', 'shared', 'acme')")
    await appendTaskRun('nightly', 'shared')
    await appendTaskRun('adhoc', 'shared')
    await appendTaskRun('adhoc', 'solo')
    expect(await tenantsOf('task_runs')).toEqual(['acme', 'beta', 'acme'])
  })

  // The schedule runner writes the row inside a block of the task's tenant and hands that tenant down: the stamp IS the block's
  // tenant, the schedule row and the agent context are not consulted (a stamp that differs from the block fails under RLS).
  it('task_runs: a block tenant given by the caller is the stamp, whatever the schedule row and the agent say', async () => {
    await seed("INSERT INTO schedules (id, schedule, agent, tenant_id) VALUES ('nightly', '0 3 * * *', 'shared', 'acme')")
    await appendTaskRun('nightly', 'shared', 'fired', 'beta')
    await appendTaskRun('adhoc', 'solo', 'fired', 'beta')
    expect(await tenantsOf('task_runs')).toEqual(['beta', 'beta'])
  })

  // The TTL prune is a cross-tenant delete: it is NOT part of the insert any more (inside a tenant block it would only reach
  // that tenant's rows) but its own call, made once per interval by the runner in its system context.
  it('task_runs: an insert no longer prunes; pruneTaskRuns removes the expired rows of EVERY tenant and nothing else', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const now = Date.now()
    const ins = (...row: unknown[]) => seed('INSERT INTO task_runs (name, agent, ts, status, tenant_id) VALUES (?, ?, ?, ?, ?)', ...row)
    await ins('old-a', 'solo', now - 31 * DAY, 'fired', 'acme')
    await ins('old-b', 'shared', now - 31 * DAY, 'fired', 'beta')
    await ins('young-a', 'solo', now - 29 * DAY, 'fired', 'acme')
    await appendTaskRun('fresh', 'solo', 'fired', 'acme')
    expect(await tenantsOf('task_runs', "name IN ('old-a', 'old-b', 'young-a', 'fresh')")).toHaveLength(4) // the insert pruned nothing
    expect(await pruneTaskRuns(now)).toBe(2)
    const left = ((await dbx.all('SELECT name FROM task_runs ORDER BY name')) as { name: string }[]).map(r => r.name)
    expect(left).toEqual(['fresh', 'young-a'])
    expect(await pruneTaskRuns(now)).toBe(0)
  })

  // The runner writes the row in a block of ONE tenant. Under row-level security a delete inside that block would only reach that
  // tenant's rows, so a tenant that stopped running would keep its expired rows for ever: the prune must stay a separate call
  // in the system context. The admin run of the suite has no policy to show it, so the cell pins the structure: an insert in the block of one tenant
  // removes NOTHING, neither the expired rows of another tenant nor the expired rows of its own; only pruneTaskRuns removes them,
  // for every tenant.
  it('task_runs: an insert in the block of one tenant leaves the expired rows of every tenant alone; only pruneTaskRuns removes them', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const now = Date.now()
    const ins = (...row: unknown[]) => seed('INSERT INTO task_runs (name, agent, ts, status, tenant_id) VALUES (?, ?, ?, ?, ?)', ...row)
    await ins('expired-in-beta', 'shared', now - 31 * DAY, 'fired', 'beta')
    await ins('expired-in-acme', 'solo', now - 31 * DAY, 'fired', 'acme')
    await runAs.tenant('acme', () => appendTaskRun('fresh-in-acme', 'solo', 'fired', 'acme'))
    const names = async (): Promise<string[]> => ((await dbx.all('SELECT name FROM task_runs ORDER BY name')) as { name: string }[]).map(r => r.name)
    expect(await names()).toEqual(['expired-in-acme', 'expired-in-beta', 'fresh-in-acme'])
    expect(await pruneTaskRuns(now)).toBe(2)
    expect(await names()).toEqual(['fresh-in-acme'])
  })

  it('hook_audit_log, store_file_audit, agent_audit_log; an event with no agent is NULL', async () => {
    await insertHookAuditLog({ agent_id: 'shared', hook_type: 'PreToolUse', verdict: 'allow' })
    await insertHookAuditLog({ hook_type: 'PreToolUse', verdict: 'allow' })
    expect(await tenantsOf('hook_audit_log')).toEqual(['beta', null])
    await logStoreFileEvent('f', 'write', 0, 1, 'solo')
    await logStoreFileEvent('f', 'write', 0, 1, null)
    expect(await tenantsOf('store_file_audit')).toEqual(['acme', null])
    // The dashboard is an actor, not an agent: never filed under default. An announced tenant wins,
    // null included; a shared agent without context stays unknown.
    await logStoreFileEvent('f', 'create', 0, 1, 'dashboard')
    await logStoreFileEvent('f', 'create', 0, 1, 'dashboard', 'beta')
    await logStoreFileEvent('f', 'create', 0, 1, 'solo', null)
    await logStoreFileEvent('f', 'create', 0, 1, 'solo', 'beta')
    expect(await tenantsOf('store_file_audit', "event_type = 'create'")).toEqual([null, 'beta', null, 'beta'])
    await writeAgentAuditLog({ agent_id: 'shared', entity: 'kanban', action: 'create' })
    expect(await tenantsOf('agent_audit_log')).toEqual(['beta'])
  })

  it('an admin audit row takes the tenant of a signed-in user, NULL for the global admin and for every other actor', async () => {
    await seed("INSERT INTO dashboard_users (username, password_hash, created_at, updated_at, tenant_id) VALUES ('tadmin', 'x', 0, 0, 'acme'), ('root', 'x', 0, 0, NULL)")
    await writeAdminAuditLog('TAdmin', 'tenant.update', 'acme', {}, { actorIsSessionUser: true })
    await writeAdminAuditLog('root', 'tenant.create', 'beta', {}, { actorIsSessionUser: true })
    await writeAdminAuditLog('ghost', 'x', 'y', {}, { actorIsSessionUser: true })
    // The same name from a caller that is not a signed-in user (a token named like the user).
    await writeAdminAuditLog('tadmin', 'x', 'y', {})
    expect(await tenantsOf('agent_audit_log', "entity = 'admin'")).toEqual(['acme', null, null, null])
  })
})

describe('token rollups keep the tenants of a shared agent apart', () => {
  beforeEach(async () => {
    await createTenant('acme', 'Acme')
    await createTenant('beta', 'Beta')
  })

  const raw = async (tenant: string, ts: number, tokens: number) =>
    seed("INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, model, tenant_id) VALUES ('shared', ?, ?, ?, 'm', ?)", `s-${tenant}-${ts}`, ts, tokens, tenant)

  it('one daily and one monthly row per tenant, and the tenant budget sees the old months', async () => {
    const old = Math.floor(Date.now() / 1000) - 100 * 86400
    await raw('acme', old, 10)
    await raw('acme', old + 60, 5)
    await raw('beta', old + 120, 7)
    await pruneTokenUsage()
    const daily = await dbx.all('SELECT tenant_id, input_tokens, row_count FROM token_usage_daily ORDER BY tenant_id')
    expect(daily).toEqual([
      { tenant_id: 'acme', input_tokens: 15, row_count: 2 },
      { tenant_id: 'beta', input_tokens: 7, row_count: 1 },
    ])
    // The local month of the rows, in the process zone, computed here and not by the database under test.
    const at = new Date(old * 1000)
    const month = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}`
    expect(await dbx.all('SELECT tenant_id, input_tokens FROM token_usage_monthly WHERE month = ? ORDER BY tenant_id', month)).toEqual([
      { tenant_id: 'acme', input_tokens: 15 },
      { tenant_id: 'beta', input_tokens: 7 },
    ])
    expect(await getMonthlyTokenSpend({ tenant: 'acme' }, old)).toBe(15)
    expect(await getMonthlyTokenSpend({ tenant: 'beta' }, old)).toBe(7)
    expect(await getMonthlyTokenSpend({}, old)).toBe(22)
  })
})

describe('labels belong to a tenant', () => {
  beforeEach(async () => {
    await createTenant('acme', 'Acme')
  })

  it('a new label is default unless a tenant is named, and the list narrows to a tenant', async () => {
    const a = await createLabel({ id: 'a', name: 'bug', color: '#fff' })
    const b = await createLabel({ id: 'b', name: 'bug', color: '#fff', tenant_id: 'acme' })
    expect([a.tenant_id, b.tenant_id]).toEqual(['default', 'acme'])
    expect((await listLabels('acme')).map(l => l.id)).toEqual(['b'])
    expect((await listLabels(null)).map(l => l.id).sort()).toEqual(['a', 'b'])
  })
})
