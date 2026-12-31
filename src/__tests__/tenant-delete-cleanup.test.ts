import { describe, it, expect, beforeEach, vi } from 'vitest'

// vault.json is file I/O and not what this suite is about (vault.test.ts covers it).
vi.mock('../web/vault.js', () => ({
  purgeSecretsForTenant: vi.fn().mockReturnValue(0),
}))

import {
  createTenant,
  deleteTenant as deleteTenantRaw,
  getAgentSetting,
  setAgentSetting,
  TENANT_PURGE_SIMPLE_TABLES,
  TENANT_PURGE_AGENT_KEYED_TABLES,
  TENANT_PURGE_HANDLED_TABLES,
  TENANT_PURGE_EXEMPT_TABLES,
} from '../db.js'
import { runAs } from '../db/context.js'
import { useTestDb, seedDbx } from './helpers/with-test-db.js'

// Real database. The point of every test here is the NEGATIVE side: after the delete, the rows of
// the other tenants (default, a sibling tenant, the `_multi_` sentinel) must still be there.

const TARGET = 'gone'
const SIBLING = 'sibling'
const OTHERS = ['default', SIBLING, '_multi_']

const { dbx } = useTestDb()

// The delete runs the way the route runs it for a logged-in global admin: a tenant delete is refused outside a
// privileged database context (tenant-delete-token-context.pg.test.ts covers the refusal).
const deleteTenant = (id: string) => runAs.admin('tenant-delete-test', () => deleteTenantRaw(id))

// Fixtures are written and read back as the database owner, past row-level security: the counts below must
// say what is really in the tables, not what a role is allowed to see. deleteTenant itself runs as usual.
const admin = () => seedDbx(dbx)

async function count(table: string, tenantId: string): Promise<number> {
  return (await admin().get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`, tenantId))!.n
}

// One row per tenant in the table. The tables with a UNIQUE key get a per-tenant value.
const SEEDERS: Record<string, (t: string) => Promise<unknown>> = {
  conversation_log: (t) => admin().run("INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, created_at, tenant_id) VALUES ('a', 'c', 'in', ?, 'text', 0, ?)", `m-${t}`, t),
  // agent_id is the primary key, so each tenant's row needs its own agent.
  agent_inflight_turns: (t) => admin().run("INSERT INTO agent_inflight_turns (agent_id, turn_id, source, prompt_hash, started_at, tenant_id) VALUES (?, ?, 'prompt', 'abcd1234', 0, ?)", `agent-${t}`, `turn-${t}`, t),
  channel_allowed_chats: (t) => admin().run("INSERT INTO channel_allowed_chats (agent_id, provider, chat_id, adopted_by, tenant_id) VALUES ('a', 'telegram', '42', 'owner', ?)", t),
  channel_credential_baseline: (t) => admin().run("INSERT INTO channel_credential_baseline (agent_id, provider, token_sha256, allow_sha256, adopted_by, tenant_id) VALUES ('a', 'telegram', 'h1', 'h2', 'owner', ?)", t),
  cost_budgets: (t) => admin().run('INSERT INTO cost_budgets (id, name, amount, tenant_id) VALUES (?, ?, 100, ?)', 'b1', 'b', t),
  egress_allowlist: (t) => admin().run("INSERT INTO egress_allowlist (value, type, tenant_id) VALUES ('example.org', 'domain', ?)", t),
  idea_box: (t) => admin().run("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES (?, 'idea', 'test', 0, 0, ?)", `idea-${t}`, t),
  vault_bindings: (t) => admin().run("INSERT INTO vault_bindings (vault_secret_id, env_var, tenant_id) VALUES ('s1', 'E', ?)", t),
  vault_secret_acl: (t) => admin().run("INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES ('s1', ?, 'agent:agent-a')", t),
  token_usage: (t) => admin().run("INSERT INTO token_usage (agent, session_id, timestamp, content_preview, tenant_id) VALUES ('a', 's', ?, 'secret text', ?)", OTHERS.concat(TARGET).indexOf(t) + 1, t),
  fleet_blackboard_history: (t) => admin().run("INSERT INTO fleet_blackboard_history (agent_id, status, summary, tenant_id) VALUES ('a', 'done', 'x', ?)", t),
  rbac_shadow_log: (t) => admin().run("INSERT INTO rbac_shadow_log (tenant_id, principal_kind, principal, role, method, route, permission, decision) VALUES (?, 'session', 'user-a', 'viewer', 'GET', '/api/memories', 'memories:read', 'permitted')", t),
  otel_spans: (t) => admin().run("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, tenant_id) VALUES (?, 's', 'a', 'op', 0, ?)", `tr-${t}`, t),
  daily_logs: (t) => admin().run("INSERT INTO daily_logs (agent_id, date, content, created_at, tenant_id) VALUES ('a', '2026-10-08', 'diary', 0, ?)", t),
  task_runs: (t) => admin().run("INSERT INTO task_runs (name, agent, ts, tenant_id) VALUES ('job', 'a', 0, ?)", t),
  background_tasks: (t) => admin().run("INSERT INTO background_tasks (id, agent_id, prompt, started_at, tenant_id) VALUES (?, 'a', 'p', 0, ?)", `bg-${t}`, t),
  skill_usage: (t) => admin().run("INSERT INTO skill_usage (agent_id, skill_name, trigger_type, created_at, tenant_id) VALUES ('a', 'sk', 'tool_call', 0, ?)", t),
  store_file_audit: (t) => admin().run("INSERT INTO store_file_audit (rel_path, event_type, created_at, tenant_id) VALUES ('f', 'write', 0, ?)", t),
  token_usage_daily: (t) => admin().run("INSERT INTO token_usage_daily (day, agent, model, tenant_id) VALUES ('2026-10-08', 'a', 'm', ?)", t),
  token_usage_monthly: (t) => admin().run("INSERT INTO token_usage_monthly (month, agent, model, tenant_id) VALUES ('2026-10', 'a', 'm', ?)", t),
  cost_line_items: async (t) => {
    await admin().run("INSERT INTO cost_sources (id, name, provider, source_type, created_at, updated_at) VALUES ('cs', 'n', 'p', 't', 0, 0) ON CONFLICT (id) DO NOTHING")
    await admin().run("INSERT INTO cost_line_items (source_id, charge_period_start, charge_period_end, charge_category, billed_cost, confidence, data_freshness, created_at, tenant_id) VALUES ('cs', 0, 1, 'c', 1, 'high', 0, 0, ?)", t)
  },
  labels: (t) => admin().run("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES (?, 'label', '#fff', 0, ?)", `lb-${t}`, t),
  skill_revisions: (t) => admin().run("INSERT INTO skill_revisions (skill_id, tenant_id, seq, action, author_kind) VALUES (?, ?, 1, 'baseline', 'system')", `sk-${t}`, t),
  import_sources: (t) => admin().run("INSERT INTO import_sources (id, type, path, created_at, updated_at, tenant_id) VALUES (?, 'local', '/x', 0, 0, ?)", `src-${t}`, t),
  import_audit_log: (t) => admin().run('INSERT INTO import_audit_log (source_id, run_at, tenant_id) VALUES (?, 0, ?)', `src-${t}`, t),
}

async function seedSimple(tenants: string[] = [TARGET, ...OTHERS]): Promise<void> {
  for (const t of tenants) {
    await SEEDERS.import_sources!(t)
    for (const table of [...TENANT_PURGE_SIMPLE_TABLES, 'import_audit_log']) await SEEDERS[table]!(t)
  }
}

async function avail(tenant: string, agent: string, enabled = 1): Promise<void> {
  await admin().run('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, ?)', tenant, agent, enabled)
}
async function setting(agent: string, key: string, tenant: string): Promise<void> {
  await admin().run("INSERT INTO agent_settings (agent_id, setting_key, setting_value, tenant_id) VALUES (?, ?, '{}', ?)", agent, key, tenant)
}
async function state(agent: string, key: string, tenant: string): Promise<void> {
  await admin().run("INSERT INTO agent_state (agent_id, state_key, state_value, tenant_id) VALUES (?, ?, '{}', ?)", agent, key, tenant)
}
async function board(agent: string, tenant: string): Promise<void> {
  await admin().run("INSERT INTO fleet_blackboard (id, agent_id, status, summary, tenant_id) VALUES (?, ?, 'active', 's', ?)", `id-${agent}`, agent, tenant)
}
const tenantOf = async (table: string, agent: string): Promise<string[]> =>
  (await admin().all<{ tenant_id: string }>(`SELECT tenant_id FROM ${table} WHERE agent_id = ?`, agent)).map((r) => r.tenant_id)

describe('deleteTenant: tenant-keyed leftovers', () => {
  beforeEach(async () => {
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
  })

  async function counts(tables: string[]): Promise<Record<string, number[]>> {
    const out: Record<string, number[]> = {}
    for (const table of tables) out[table] = await Promise.all(OTHERS.map((o) => count(table, o)))
    return out
  }

  it('removes the target tenant\'s rows in every simple table and import table, and only those', async () => {
    await seedSimple()
    const tables = [...TENANT_PURGE_SIMPLE_TABLES, 'import_sources', 'import_audit_log']
    // A fresh DB already carries seeded rows for `default` (egress allowlist), so compare before/after, not to 1.
    const before = await counts(tables)
    const result = await deleteTenant(TARGET)

    const after = await counts(tables)
    for (const table of tables) {
      expect(await count(table, TARGET), `${table}: target rows`).toBe(0)
      expect(after[table], `${table}: other tenants' rows`).toEqual(before[table])
      expect(result.purged[table], `${table}: purged count`).toBe(1)
    }
  })

  it('reports zero counts for an empty tenant and no exclusive agents', async () => {
    // The other tenants are full: a statement that lost its tenant filter would report their rows.
    await seedSimple(OTHERS)
    await avail(SIBLING, 'other')
    await setting('other', 'context_guard', SIBLING)
    await state('other', 'gate_run_state', SIBLING)
    await board('other', SIBLING)
    await admin().run("INSERT INTO memories (chat_id, agent_id, category, sector, content, created_at, accessed_at, tenant_id) VALUES ('c', 'other', 'warm', 'semantic', 'kept', 0, 0, ?)", SIBLING)
    await admin().run("INSERT INTO schedules (id, schedule, agent, tenant_id) VALUES ('nightly', '0 3 * * *', 'other', ?)", SIBLING)

    const result = await deleteTenant(TARGET)
    expect(result.memoriesDeleted).toBe(0)
    expect(result.exclusiveAgents).toEqual([])
    expect(result.scheduleNames).toEqual([])
    for (const n of Object.values(result.purged)) expect(n).toBe(0)
    expect(await count('memories', SIBLING)).toBe(1)
    expect(await count('schedules', SIBLING)).toBe(1)
  })
})

describe('deleteTenant: agent-keyed rows', () => {
  beforeEach(async () => {
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
    // solo: only serves TARGET. shared: serves TARGET and default. other: only SIBLING. fleet: no availability row at all.
    await avail(TARGET, 'solo'); await avail(TARGET, 'shared'); await avail('default', 'shared'); await avail(SIBLING, 'other')
    for (const agent of ['solo', 'shared', 'other', 'fleet']) {
      await setting(agent, 'context_guard', agent === 'solo' || agent === 'shared' ? TARGET : agent === 'other' ? SIBLING : 'default')
      await state(agent, 'gate_run_state', agent === 'solo' || agent === 'shared' ? TARGET : agent === 'other' ? SIBLING : 'default')
    }
    await board('solo', TARGET); await board('shared', TARGET); await board('other', SIBLING); await board('fleet', 'default')
  })

  it('names the agents that serve only the deleted tenant, in the result', async () => {
    expect((await deleteTenant(TARGET)).exclusiveAgents).toEqual(['solo'])
  })

  it('deletes the exclusive agent\'s settings, state and blackboard row', async () => {
    await deleteTenant(TARGET)
    for (const table of TENANT_PURGE_AGENT_KEYED_TABLES) expect(await tenantOf(table, 'solo'), table).toEqual([])
  })

  it('keeps a shared agent\'s configuration and re-tags it to default (not deleted, not left on the dead tenant)', async () => {
    const result = await deleteTenant(TARGET)
    for (const table of TENANT_PURGE_AGENT_KEYED_TABLES) expect(await tenantOf(table, 'shared'), table).toEqual(['default'])
    expect(result.purged.agent_settings_retagged).toBe(1)
    expect(result.purged.agent_settings).toBe(1)
  })

  // agent_settings is read through a synchronous write-through cache, and deleteTenant writes the table past
  // that cache. The cache only learns of the delete and the re-tag from loadAgentSettingsCacheAsync(),
  // so the tests above (which read the table) cannot see it missing. This one reads what a caller reads, and
  // primes the cache with write-through writes first: a row seeded by raw SQL would not be in the cache
  // before the delete, and a stale-cache bug would pass unnoticed.
  it('the cached read sees the delete and the re-tag, not the rows as they were before', async () => {
    await setAgentSetting('solo', 'auto_restart', { enabled: true }, TARGET)
    await setAgentSetting('shared', 'auto_restart', { enabled: true }, TARGET)
    expect(getAgentSetting('solo', 'auto_restart')?.tenant_id).toBe(TARGET)
    expect(getAgentSetting('shared', 'auto_restart')?.tenant_id).toBe(TARGET)

    await deleteTenant(TARGET)

    expect(getAgentSetting('solo', 'auto_restart')).toBeUndefined()
    expect(getAgentSetting('shared', 'auto_restart')?.tenant_id).toBe('default')
  })

  it('does not touch the rows of agents that never served the deleted tenant', async () => {
    await deleteTenant(TARGET)
    for (const table of TENANT_PURGE_AGENT_KEYED_TABLES) {
      expect(await tenantOf(table, 'other'), table).toEqual([SIBLING])
      expect(await tenantOf(table, 'fleet'), table).toEqual(['default'])
    }
  })

  it('does not count a disabled availability row as a second tenant: the agent is still exclusive', async () => {
    await avail(SIBLING, 'solo', 0)
    expect((await deleteTenant(TARGET)).exclusiveAgents).toEqual(['solo'])
    expect(await tenantOf('agent_settings', 'solo')).toEqual([])
  })

  it('an agent whose only availability row for the tenant is disabled is not exclusive: its row is re-tagged, not deleted', async () => {
    await avail(TARGET, 'ghost', 0)
    await setting('ghost', 'auto_restart', TARGET)
    const result = await deleteTenant(TARGET)
    expect(result.exclusiveAgents).toEqual(['solo'])
    expect(await tenantOf('agent_settings', 'ghost')).toEqual(['default'])
  })

  it('does not delete a row of an exclusive agent that is tagged with another tenant', async () => {
    await admin().run("UPDATE agent_settings SET tenant_id = 'default' WHERE agent_id = 'solo'")
    await deleteTenant(TARGET)
    expect(await tenantOf('agent_settings', 'solo')).toEqual(['default'])
  })
})

describe('deleteTenant: the approval journal', () => {
  it("removes the deleted tenant's approval events and leaves every other tenant's", async () => {
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
    for (const t of [TARGET, SIBLING, 'default']) {
      await admin().run("INSERT INTO approval_events (approval_id, tenant_id, event, created_at) VALUES (?, ?, 'consumed', 0)", `ap-${t}`, t)
    }
    await deleteTenant(TARGET)
    expect(await count('approval_events', TARGET)).toBe(0)
    expect(await count('approval_events', SIBLING)).toBe(1)
    expect(await count('approval_events', 'default')).toBe(1)
  })
})

describe('deleteTenant: drift guard', () => {
  it('every table with a tenant_id column is either purged, handled, agent-keyed or explicitly exempt', async () => {
    // pg_catalog, not information_schema: the latter hides a table the reading role has no right on.
    const tenantTables = (
      await admin().all<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
          WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
      )
    ).map((r) => r.name)
    // tenants itself is dropped by the last statement and has `id`, not `tenant_id`; this guards the guard.
    expect(tenantTables.length).toBeGreaterThan(25)

    const known = new Set<string>([
      ...TENANT_PURGE_SIMPLE_TABLES, ...TENANT_PURGE_AGENT_KEYED_TABLES, ...TENANT_PURGE_HANDLED_TABLES, ...TENANT_PURGE_EXEMPT_TABLES,
    ])
    const unknownTables = tenantTables.filter((t) => !known.has(t))
    // A new tenant_id table lands here: add it to deleteTenant and to one of the sets, or exempt it with a reason.
    expect(unknownTables).toEqual([])
    // And the other way round: a set entry for a table that no longer exists is a stale registry.
    expect([...known].filter((t) => !tenantTables.includes(t))).toEqual([])
  })

  it('the sets do not overlap', () => {
    const all = [...TENANT_PURGE_SIMPLE_TABLES, ...TENANT_PURGE_AGENT_KEYED_TABLES, ...TENANT_PURGE_HANDLED_TABLES, ...TENANT_PURGE_EXEMPT_TABLES]
    expect(new Set(all).size).toBe(all.length)
  })
})

// The three cascade behaviours admin-tenant-delete.test.ts used to check on a hand-copied schema. Real deleteTenant here.
describe('deleteTenant: skills, schedules and SSH vault rows (the real cascade)', () => {
  beforeEach(async () => {
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
  })

  it('deletes the skills of the tenant and its grants in both directions; a sibling skill stays', async () => {
    await admin().run(`INSERT INTO skills (id, name, content, tenant_id) VALUES ('sk-gone', 'Gone skill', 'x', '${TARGET}')`)
    await admin().run(`INSERT INTO skills (id, name, content, tenant_id) VALUES ('sk-sib', 'Sibling skill', 'y', '${SIBLING}')`)
    await admin().run(`INSERT INTO skill_tenant_access (skill_id, tenant_id) VALUES ('sk-sib', '${TARGET}')`)
    await admin().run(`INSERT INTO skill_tenant_access (skill_id, tenant_id) VALUES ('sk-gone', '${SIBLING}')`)
    await deleteTenant(TARGET)
    expect(await admin().get('SELECT id FROM skills WHERE id = ?', 'sk-gone')).toBeUndefined()
    expect(await admin().all('SELECT skill_id FROM skill_tenant_access WHERE tenant_id = ?', TARGET)).toEqual([])
    expect(await admin().all('SELECT skill_id FROM skill_tenant_access WHERE skill_id = ?', 'sk-gone')).toEqual([])
    expect(await admin().get('SELECT id FROM skills WHERE id = ?', 'sk-sib')).toBeDefined()
  })

  it('deletes the schedules of the tenant and names them in the result; a sibling schedule stays', async () => {
    await admin().run(`INSERT INTO schedules (id, prompt, schedule, agent, tenant_id) VALUES ('gone-daily', 'p', '0 9 * * *', 'a', '${TARGET}')`)
    await admin().run(`INSERT INTO schedules (id, prompt, schedule, agent, tenant_id) VALUES ('sib-daily', 'p', '0 9 * * *', 'a', '${SIBLING}')`)
    const result = await deleteTenant(TARGET)
    expect(result.scheduleNames).toEqual(['gone-daily'])
    expect(await admin().get('SELECT id FROM schedules WHERE id = ?', 'gone-daily')).toBeUndefined()
    expect(await admin().get('SELECT id FROM schedules WHERE id = ?', 'sib-daily')).toBeDefined()
  })

  it('deletes the SSH keys and servers of the tenant; a sibling keeps both', async () => {
    await admin().run(`INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id)
       VALUES ('key-gone', 'Key G', 'deploy', 'vk-gone', 'ssh-ed25519 AAA', 'fp-gone', 1, '${TARGET}')`)
    await admin().run(`INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id)
       VALUES ('key-sib', 'Key S', 'deploy', 'vk-sib', 'ssh-ed25519 BBB', 'fp-sib', 1, '${SIBLING}')`)
    await admin().run(`INSERT INTO vault_ssh_servers (id, name, host, username, ssh_key_id, created_at, updated_at, tenant_id)
       VALUES ('srv-gone', 'Server G', 'host-gone.example', 'deploy', 'key-gone', 1, 1, '${TARGET}')`)
    await admin().run(`INSERT INTO vault_ssh_servers (id, name, host, username, ssh_key_id, created_at, updated_at, tenant_id)
       VALUES ('srv-sib', 'Server S', 'host-sib.example', 'deploy', 'key-sib', 1, 1, '${SIBLING}')`)
    await deleteTenant(TARGET)
    expect(await count('vault_ssh_keys', TARGET)).toBe(0)
    expect(await count('vault_ssh_servers', TARGET)).toBe(0)
    expect(await admin().get('SELECT id FROM vault_ssh_keys WHERE id = ?', 'key-sib')).toBeDefined()
    expect(await admin().get('SELECT id FROM vault_ssh_servers WHERE id = ?', 'srv-sib')).toBeDefined()
  })
})

describe('deleteTenant: tombstones and untouched rollups', () => {
  beforeEach(async () => {
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
  })

  it('keeps the api_tokens row as a revoked tombstone', async () => {
    await admin().run("INSERT INTO api_tokens (name, token_hash, role, tenant_id, created_at) VALUES ('n', 'h', 'admin', ?, 0)", TARGET)
    await admin().run("INSERT INTO api_tokens (name, token_hash, role, tenant_id, created_at) VALUES ('n2', 'h2', 'admin', ?, 0)", SIBLING)
    await deleteTenant(TARGET)
    const row = await admin().get<{ revoked_at: number | null }>("SELECT revoked_at FROM api_tokens WHERE token_hash = 'h'")
    expect(row).toBeDefined()
    expect(row!.revoked_at).not.toBeNull()
    expect((await admin().get<{ revoked_at: number | null }>("SELECT revoked_at FROM api_tokens WHERE token_hash = 'h2'"))!.revoked_at).toBeNull()
  })

  it('keeps the governance trail (agent and hook audit rows) of the deleted tenant', async () => {
    await admin().run("INSERT INTO agent_audit_log (agent_id, entity, action, tenant_id) VALUES ('a', 'agent', 'update', ?)", TARGET)
    await admin().run("INSERT INTO hook_audit_log (ts, agent_id, hook_type, verdict, tenant_id) VALUES (0, 'a', 'PreToolUse', 'allow', ?)", TARGET)
    await deleteTenant(TARGET)
    expect(await count('agent_audit_log', TARGET)).toBe(1)
    expect(await count('hook_audit_log', TARGET)).toBe(1)
  })

  it('drops the card links of a purged label even when the card belongs to another tenant', async () => {
    await admin().run("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lb', 'l', '#fff', 0, ?)", TARGET)
    await admin().run("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lb-kept', 'l', '#fff', 0, 'default')")
    await admin().run("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('kc', 't', 'planned', 'normal', 0, 0, 'default')")
    await admin().run("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('kc', 'lb', 0), ('kc', 'lb-kept', 0)")
    await deleteTenant(TARGET)
    expect(await admin().get("SELECT COUNT(*) AS n FROM kanban_card_labels WHERE label_id = 'lb'")).toEqual({ n: 0 })
    expect(await admin().get("SELECT COUNT(*) AS n FROM kanban_card_labels WHERE label_id = 'lb-kept'")).toEqual({ n: 1 })
    expect(await admin().get("SELECT COUNT(*) AS n FROM kanban_cards WHERE id = 'kc'")).toEqual({ n: 1 })
  })
})
