import { describe, it, expect, beforeEach, vi } from 'vitest'

// vault.json is file I/O and not what this suite is about (vault.test.ts covers it).
vi.mock('../web/vault.js', () => ({
  purgeSecretsForTenant: vi.fn().mockReturnValue(0),
}))

import {
  initDatabase,
  getDb,
  createTenant,
  deleteTenant,
  getAgentSetting,
  setAgentSetting,
  TENANT_PURGE_SIMPLE_TABLES,
  TENANT_PURGE_AGENT_KEYED_TABLES,
  TENANT_PURGE_HANDLED_TABLES,
  TENANT_PURGE_EXEMPT_TABLES,
} from '../db.js'

// Real in-memory DB. The point of every test here is the NEGATIVE side: after the delete, the rows of
// the other tenants (default, a sibling tenant, the `_multi_` sentinel) must still be there.

const TARGET = 'gone'
const SIBLING = 'sibling'
const OTHERS = ['default', SIBLING, '_multi_']

function db() { return getDb() }

function count(table: string, tenantId: string): number {
  return (db().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenantId) as { n: number }).n
}

// One row per tenant in the table. The tables with a UNIQUE key get a per-tenant value.
const SEEDERS: Record<string, (t: string) => void> = {
  conversation_log: (t) => db().prepare("INSERT INTO conversation_log (agent_id, chat_id, direction, message_id, text, created_at, tenant_id) VALUES ('a', 'c', 'in', ?, 'text', 0, ?)").run(`m-${t}`, t),
  // agent_id is the primary key, so each tenant's row needs its own agent.
  agent_inflight_turns: (t) => db().prepare("INSERT INTO agent_inflight_turns (agent_id, turn_id, source, prompt_hash, started_at, tenant_id) VALUES (?, ?, 'prompt', 'abcd1234', 0, ?)").run(`agent-${t}`, `turn-${t}`, t),
  channel_allowed_chats: (t) => db().prepare("INSERT INTO channel_allowed_chats (agent_id, provider, chat_id, adopted_by, tenant_id) VALUES ('a', 'telegram', '42', 'owner', ?)").run(t),
  channel_credential_baseline: (t) => db().prepare("INSERT INTO channel_credential_baseline (agent_id, provider, token_sha256, allow_sha256, adopted_by, tenant_id) VALUES ('a', 'telegram', 'h1', 'h2', 'owner', ?)").run(t),
  cost_budgets: (t) => db().prepare('INSERT INTO cost_budgets (id, name, amount, tenant_id) VALUES (?, ?, 100, ?)').run('b1', 'b', t),
  egress_allowlist: (t) => db().prepare("INSERT INTO egress_allowlist (value, type, tenant_id) VALUES ('example.org', 'domain', ?)").run(t),
  idea_box: (t) => db().prepare("INSERT INTO idea_box (id, title, created_at, updated_at, tenant_id) VALUES (?, 'idea', 0, 0, ?)").run(`idea-${t}`, t),
  vault_bindings: (t) => db().prepare("INSERT INTO vault_bindings (vault_secret_id, env_var, tenant_id) VALUES ('s1', 'E', ?)").run(t),
  vault_secret_acl: (t) => db().prepare("INSERT INTO vault_secret_acl (vault_secret_id, tenant_id, grantee) VALUES ('s1', ?, 'agent:agent-a')").run(t),
  token_usage: (t) => db().prepare("INSERT INTO token_usage (agent, session_id, timestamp, content_preview, tenant_id) VALUES ('a', 's', ?, 'secret text', ?)").run(OTHERS.concat(TARGET).indexOf(t) + 1, t),
  fleet_blackboard_history: (t) => db().prepare("INSERT INTO fleet_blackboard_history (agent_id, status, summary, tenant_id) VALUES ('a', 'done', 'x', ?)").run(t),
  rbac_shadow_log: (t) => db().prepare("INSERT INTO rbac_shadow_log (tenant_id, principal_kind, principal, role, method, route, permission, decision) VALUES (?, 'session', 'user-a', 'viewer', 'GET', '/api/memories', 'memories:read', 'permitted')").run(t),
  otel_spans: (t) => db().prepare("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, tenant_id) VALUES (?, 's', 'a', 'op', 0, ?)").run(`tr-${t}`, t),
  daily_logs: (t) => db().prepare("INSERT INTO daily_logs (agent_id, date, content, created_at, tenant_id) VALUES ('a', '2026-10-08', 'diary', 0, ?)").run(t),
  task_runs: (t) => db().prepare("INSERT INTO task_runs (name, agent, ts, tenant_id) VALUES ('job', 'a', 0, ?)").run(t),
  background_tasks: (t) => db().prepare("INSERT INTO background_tasks (id, agent_id, prompt, started_at, tenant_id) VALUES (?, 'a', 'p', 0, ?)").run(`bg-${t}`, t),
  skill_usage: (t) => db().prepare("INSERT INTO skill_usage (agent_id, skill_name, trigger_type, created_at, tenant_id) VALUES ('a', 'sk', 'tool_call', 0, ?)").run(t),
  store_file_audit: (t) => db().prepare("INSERT INTO store_file_audit (rel_path, event_type, created_at, tenant_id) VALUES ('f', 'write', 0, ?)").run(t),
  token_usage_daily: (t) => db().prepare("INSERT INTO token_usage_daily (day, agent, model, tenant_id) VALUES ('2026-10-08', 'a', 'm', ?)").run(t),
  token_usage_monthly: (t) => db().prepare("INSERT INTO token_usage_monthly (month, agent, model, tenant_id) VALUES ('2026-10', 'a', 'm', ?)").run(t),
  cost_line_items: (t) => {
    db().prepare("INSERT OR IGNORE INTO cost_sources (id, name, provider, source_type, created_at, updated_at) VALUES ('cs', 'n', 'p', 't', 0, 0)").run()
    db().prepare("INSERT INTO cost_line_items (source_id, charge_period_start, charge_period_end, charge_category, billed_cost, confidence, data_freshness, created_at, tenant_id) VALUES ('cs', 0, 1, 'c', 1, 'high', 0, 0, ?)").run(t)
  },
  labels: (t) => db().prepare("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES (?, 'label', '#fff', 0, ?)").run(`lb-${t}`, t),
  skill_revisions: (t) => db().prepare("INSERT INTO skill_revisions (skill_id, tenant_id, seq, action, author_kind) VALUES (?, ?, 1, 'baseline', 'system')").run(`sk-${t}`, t),
  import_sources: (t) => db().prepare("INSERT INTO import_sources (id, type, path, created_at, updated_at, tenant_id) VALUES (?, 'local', '/x', 0, 0, ?)").run(`src-${t}`, t),
  import_audit_log: (t) => db().prepare('INSERT INTO import_audit_log (source_id, run_at, tenant_id) VALUES (?, 0, ?)').run(`src-${t}`, t),
}

function seedSimple(): void {
  for (const t of [TARGET, ...OTHERS]) {
    SEEDERS.import_sources!(t)
    for (const table of [...TENANT_PURGE_SIMPLE_TABLES, 'import_audit_log']) SEEDERS[table]!(t)
  }
}

describe('deleteTenant: tenant-keyed leftovers', () => {
  beforeEach(async () => {
    initDatabase(':memory:')
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
  })

  it('removes the target tenant\'s rows in every simple table and import table, and only those', async () => {
    seedSimple()
    const tables = [...TENANT_PURGE_SIMPLE_TABLES, 'import_sources', 'import_audit_log']
    // A fresh DB already carries seeded rows for `default` (egress allowlist), so compare before/after, not to 1.
    const before = Object.fromEntries(tables.map((t) => [t, OTHERS.map((o) => count(t, o))]))
    const result = await deleteTenant(TARGET)

    for (const table of tables) {
      expect(count(table, TARGET), `${table}: target rows`).toBe(0)
      expect(OTHERS.map((o) => count(table, o)), `${table}: other tenants' rows`).toEqual(before[table])
      expect(result.purged[table], `${table}: purged count`).toBe(1)
    }
  })

  it('reports zero counts for an empty tenant and no exclusive agents', async () => {
    const result = await deleteTenant(TARGET)
    expect(result.memoriesDeleted).toBe(0)
    expect(result.exclusiveAgents).toEqual([])
    for (const n of Object.values(result.purged)) expect(n).toBe(0)
  })
})

describe('deleteTenant: agent-keyed rows', () => {
  function avail(tenant: string, agent: string, enabled = 1) {
    db().prepare('INSERT INTO tenant_agent_availability (tenant_id, agent_id, enabled) VALUES (?, ?, ?)').run(tenant, agent, enabled)
  }
  function setting(agent: string, key: string, tenant: string) {
    db().prepare("INSERT INTO agent_settings (agent_id, setting_key, setting_value, tenant_id) VALUES (?, ?, '{}', ?)").run(agent, key, tenant)
  }
  function state(agent: string, key: string, tenant: string) {
    db().prepare("INSERT INTO agent_state (agent_id, state_key, state_value, tenant_id) VALUES (?, ?, '{}', ?)").run(agent, key, tenant)
  }
  function board(agent: string, tenant: string) {
    db().prepare("INSERT INTO fleet_blackboard (id, agent_id, status, summary, tenant_id) VALUES (?, ?, 'active', 's', ?)").run(`id-${agent}`, agent, tenant)
  }
  const tenantOf = (table: string, agent: string) =>
    (db().prepare(`SELECT tenant_id FROM ${table} WHERE agent_id = ?`).all(agent) as { tenant_id: string }[]).map((r) => r.tenant_id)

  beforeEach(async () => {
    initDatabase(':memory:')
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
    // solo: only serves TARGET. shared: serves TARGET and default. other: only SIBLING. fleet: no availability row at all.
    avail(TARGET, 'solo'); avail(TARGET, 'shared'); avail('default', 'shared'); avail(SIBLING, 'other')
    for (const agent of ['solo', 'shared', 'other', 'fleet']) {
      setting(agent, 'context_guard', agent === 'solo' || agent === 'shared' ? TARGET : agent === 'other' ? SIBLING : 'default')
      state(agent, 'gate_run_state', agent === 'solo' || agent === 'shared' ? TARGET : agent === 'other' ? SIBLING : 'default')
    }
    board('solo', TARGET); board('shared', TARGET); board('other', SIBLING); board('fleet', 'default')
  })

  it('names the agents that serve only the deleted tenant, in the result', async () => {
    expect((await deleteTenant(TARGET)).exclusiveAgents).toEqual(['solo'])
  })

  it('deletes the exclusive agent\'s settings, state and blackboard row', async () => {
    await deleteTenant(TARGET)
    for (const table of TENANT_PURGE_AGENT_KEYED_TABLES) expect(tenantOf(table, 'solo'), table).toEqual([])
  })

  it('keeps a shared agent\'s configuration and re-tags it to default (not deleted, not left on the dead tenant)', async () => {
    const result = await deleteTenant(TARGET)
    for (const table of TENANT_PURGE_AGENT_KEYED_TABLES) expect(tenantOf(table, 'shared'), table).toEqual(['default'])
    expect(result.purged.agent_settings_retagged).toBe(1)
    expect(result.purged.agent_settings).toBe(1)
  })

  // agent_settings is read through a synchronous write-through cache, and deleteTenant writes the table on
  // the raw connection. The cache only learns of the delete and the re-tag from loadAgentSettingsCacheAsync(),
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
      expect(tenantOf(table, 'other'), table).toEqual([SIBLING])
      expect(tenantOf(table, 'fleet'), table).toEqual(['default'])
    }
  })

  it('does not count a disabled availability row as a second tenant: the agent is still exclusive', async () => {
    avail(SIBLING, 'solo', 0)
    expect((await deleteTenant(TARGET)).exclusiveAgents).toEqual(['solo'])
    expect(tenantOf('agent_settings', 'solo')).toEqual([])
  })

  it('an agent whose only availability row for the tenant is disabled is not exclusive: its row is re-tagged, not deleted', async () => {
    avail(TARGET, 'ghost', 0)
    setting('ghost', 'auto_restart', TARGET)
    const result = await deleteTenant(TARGET)
    expect(result.exclusiveAgents).toEqual(['solo'])
    expect(tenantOf('agent_settings', 'ghost')).toEqual(['default'])
  })

  it('does not delete a row of an exclusive agent that is tagged with another tenant', async () => {
    db().prepare("UPDATE agent_settings SET tenant_id = 'default' WHERE agent_id = 'solo'").run()
    await deleteTenant(TARGET)
    expect(tenantOf('agent_settings', 'solo')).toEqual(['default'])
  })
})

describe('deleteTenant: the approval journal', () => {
  beforeEach(() => {
    initDatabase(':memory:')
  })

  it("removes the deleted tenant's approval events and leaves every other tenant's", async () => {
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
    for (const t of [TARGET, SIBLING, 'default']) {
      db().prepare("INSERT INTO approval_events (approval_id, tenant_id, event, created_at) VALUES (?, ?, 'consumed', 0)").run(`ap-${t}`, t)
    }
    await deleteTenant(TARGET)
    expect(count('approval_events', TARGET)).toBe(0)
    expect(count('approval_events', SIBLING)).toBe(1)
    expect(count('approval_events', 'default')).toBe(1)
  })
})

describe('deleteTenant: drift guard', () => {
  it('every table with a tenant_id column is either purged, handled, agent-keyed or explicitly exempt', () => {
    initDatabase(':memory:')
    const tables = (db().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' AND name NOT LIKE 'sqlite_%'",
    ).all() as { name: string }[]).map((r) => r.name)
    const tenantTables = tables.filter((name) =>
      (db().prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).some((c) => c.name === 'tenant_id'))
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
    initDatabase(':memory:')
    await createTenant(TARGET, 'Gone')
    await createTenant(SIBLING, 'Sibling')
  })

  it('deletes the skills of the tenant and its grants in both directions; a sibling skill stays', async () => {
    db().exec(`
      INSERT INTO skills (id, name, content, tenant_id) VALUES ('sk-gone', 'Gone skill', 'x', '${TARGET}');
      INSERT INTO skills (id, name, content, tenant_id) VALUES ('sk-sib', 'Sibling skill', 'y', '${SIBLING}');
      INSERT INTO skill_tenant_access (skill_id, tenant_id) VALUES ('sk-sib', '${TARGET}');
      INSERT INTO skill_tenant_access (skill_id, tenant_id) VALUES ('sk-gone', '${SIBLING}');
    `)
    await deleteTenant(TARGET)
    expect(db().prepare('SELECT id FROM skills WHERE id = ?').get('sk-gone')).toBeUndefined()
    expect(db().prepare('SELECT skill_id FROM skill_tenant_access WHERE tenant_id = ?').all(TARGET)).toEqual([])
    expect(db().prepare('SELECT skill_id FROM skill_tenant_access WHERE skill_id = ?').all('sk-gone')).toEqual([])
    expect(db().prepare('SELECT id FROM skills WHERE id = ?').get('sk-sib')).toBeDefined()
  })

  it('deletes the schedules of the tenant and names them in the result; a sibling schedule stays', async () => {
    db().exec(`
      INSERT INTO schedules (id, prompt, schedule, agent, tenant_id) VALUES ('gone-daily', 'p', '0 9 * * *', 'a', '${TARGET}');
      INSERT INTO schedules (id, prompt, schedule, agent, tenant_id) VALUES ('sib-daily', 'p', '0 9 * * *', 'a', '${SIBLING}');
    `)
    const result = await deleteTenant(TARGET)
    expect(result.scheduleNames).toEqual(['gone-daily'])
    expect(db().prepare('SELECT id FROM schedules WHERE id = ?').get('gone-daily')).toBeUndefined()
    expect(db().prepare('SELECT id FROM schedules WHERE id = ?').get('sib-daily')).toBeDefined()
  })

  it('deletes the SSH keys and servers of the tenant; a sibling keeps both', async () => {
    db().exec(`
      INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id)
        VALUES ('key-gone', 'Key G', 'deploy', 'vk-gone', 'ssh-ed25519 AAA', 'fp-gone', 1, '${TARGET}');
      INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, created_at, tenant_id)
        VALUES ('key-sib', 'Key S', 'deploy', 'vk-sib', 'ssh-ed25519 BBB', 'fp-sib', 1, '${SIBLING}');
      INSERT INTO vault_ssh_servers (id, name, host, username, ssh_key_id, created_at, updated_at, tenant_id)
        VALUES ('srv-gone', 'Server G', 'host-gone.example', 'deploy', 'key-gone', 1, 1, '${TARGET}');
      INSERT INTO vault_ssh_servers (id, name, host, username, ssh_key_id, created_at, updated_at, tenant_id)
        VALUES ('srv-sib', 'Server S', 'host-sib.example', 'deploy', 'key-sib', 1, 1, '${SIBLING}');
    `)
    await deleteTenant(TARGET)
    expect(count('vault_ssh_keys', TARGET)).toBe(0)
    expect(count('vault_ssh_servers', TARGET)).toBe(0)
    expect(db().prepare('SELECT id FROM vault_ssh_keys WHERE id = ?').get('key-sib')).toBeDefined()
    expect(db().prepare('SELECT id FROM vault_ssh_servers WHERE id = ?').get('srv-sib')).toBeDefined()
  })
})

describe('deleteTenant: tombstones and untouched rollups', () => {
  beforeEach(async () => {
    initDatabase(':memory:')
    await createTenant(TARGET, 'Gone')
  })

  it('keeps the api_tokens row as a revoked tombstone', async () => {
    db().prepare("INSERT INTO api_tokens (name, token_hash, role, tenant_id, created_at) VALUES ('n', 'h', 'admin', ?, 0)").run(TARGET)
    await deleteTenant(TARGET)
    const row = db().prepare("SELECT revoked_at FROM api_tokens WHERE token_hash = 'h'").get() as { revoked_at: number | null } | undefined
    expect(row).toBeDefined()
    expect(row!.revoked_at).not.toBeNull()
  })

  it('keeps the governance trail (agent and hook audit rows) of the deleted tenant', async () => {
    db().prepare("INSERT INTO agent_audit_log (agent_id, entity, action, tenant_id) VALUES ('a', 'agent', 'update', ?)").run(TARGET)
    db().prepare("INSERT INTO hook_audit_log (ts, agent_id, hook_type, verdict, tenant_id) VALUES (0, 'a', 'PreToolUse', 'allow', ?)").run(TARGET)
    await deleteTenant(TARGET)
    expect(count('agent_audit_log', TARGET)).toBe(1)
    expect(count('hook_audit_log', TARGET)).toBe(1)
  })

  it('drops the card links of a purged label even when the card belongs to another tenant', async () => {
    db().prepare("INSERT INTO labels (id, name, color, created_at, tenant_id) VALUES ('lb', 'l', '#fff', 0, ?)").run(TARGET)
    db().prepare("INSERT INTO kanban_cards (id, title, status, priority, created_at, updated_at, tenant_id) VALUES ('kc', 't', 'planned', 'normal', 0, 0, 'default')").run()
    db().prepare("INSERT INTO kanban_card_labels (card_id, label_id, created_at) VALUES ('kc', 'lb', 0)").run()
    await deleteTenant(TARGET)
    expect(db().prepare("SELECT COUNT(*) AS n FROM kanban_card_labels WHERE label_id = 'lb'").get()).toEqual({ n: 0 })
    expect(db().prepare("SELECT COUNT(*) AS n FROM kanban_cards WHERE id = 'kc'").get()).toEqual({ n: 1 })
  })
})
