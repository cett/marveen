// Read/write access to agent_settings (migration 0058; #985 group 3/8).
//
// Backs three per-agent config JSON side-cars: store/context-guard.json,
// store/auto-restart.json, and the config half of store/context-restart-gate.json
// (the run-state half, context-restart-gate-state.json, stays file-based --
// group 4/8, no HTTP route touches it). One row per (agent_id, setting_key);
// setting_value is the normalized config object as JSON text -- the three
// configs have unrelated shapes, so this stays a single narrow module rather
// than three near-identical ones.
//
// Unlike egress-allowlist.ts (module has no tenant knowledge of its own,
// tenant_id is just a filter the caller passes through), this module also
// has no tenant knowledge -- the CALLER (agents-process.ts route, or the
// importer below) resolves which tenant a row belongs to via
// agentBelongsToTenant()/resolveAgentOwningTenantId() (db/agents.ts) and
// passes it in. Keeping that resolution out of this module mirrors the
// existing db/*.ts split (agents.ts owns tenant_agent_availability, this
// module just stores what it's told).
//
// Reads stay synchronous (agent-settings-cache.ts, the model_profile_map/
// system_config pattern): context-guard-runner.ts, auto-restart-runner.ts,
// startup-reconciliation.ts and the agent-detail routes reach
// getAgentSetting/listAgentSettingsByKey on a synchronous path and must not
// become asynchronous. Writes go through the async facade -- their callers
// (the two dashboard PUT routes, fleet-transfer.ts's import) already are, or
// can be, async. `importAgentSettingsFromFile` below stays on the raw
// connection: it is the boot-sync twin (db/index.ts's migrator), the same
// shape as cost-budgets.ts/vault-bindings.ts's file migrators.

import { dbx, type SqlOps } from './facade.js'
import { cachedAgentSetting, cachedAgentSettingsByKey, cacheAfterAgentSettingWriteAsync } from './agent-settings-cache.js'

export type AgentSettingKey = 'context_guard' | 'auto_restart' | 'context_restart_gate'

export interface AgentSettingRow {
  agent_id: string
  setting_key: AgentSettingKey
  setting_value: string
  tenant_id: string
  updated_at: number
}

const SELECT_COLUMNS = 'agent_id, setting_key, setting_value, tenant_id, updated_at'

export function getAgentSetting(agentId: string, key: AgentSettingKey): AgentSettingRow | undefined {
  return cachedAgentSetting(agentId, key) ?? undefined
}

/**
 * Upsert one agent's setting. `value` is JSON-stringified as stored (callers
 * pass the already-normalized config object, mirroring how the JSON
 * side-cars held one normalized entry per agent). `tenantId` defaults to
 * 'default' for callers (tests, scripts) that have no tenant context --
 * the route always resolves and passes the real owning tenant.
 * `ops` is the transaction handle of a caller that holds one (the fleet import body); the cache read-back runs on it too.
 */
export async function setAgentSetting(agentId: string, key: AgentSettingKey, value: unknown, tenantId = 'default', ops: SqlOps = dbx): Promise<void> {
  await ops.run(`
    INSERT INTO agent_settings (agent_id, setting_key, setting_value, tenant_id, updated_at)
    VALUES (?, ?, ?, ?, unixepoch())
    ON CONFLICT(agent_id, setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      tenant_id = excluded.tenant_id,
      updated_at = excluded.updated_at
  `, agentId, key, JSON.stringify(value), tenantId)
  await cacheAfterAgentSettingWriteAsync(agentId, key, ops)
}

/** All agents with an explicit row for `key`, keyed by agent_id, parsed
 *  back to objects. Mirrors the JSON side-cars' readAllXConfigs() shape --
 *  used by fleet-transfer.ts export and by any future "list every agent's
 *  config" caller. */
export function listAgentSettingsByKey(key: AgentSettingKey): Record<string, unknown> {
  return cachedAgentSettingsByKey(key) ?? {}
}
