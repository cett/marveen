// Read/write access to agent_state (migration 0060; #985 group 4/8).
//
// Backs per-agent RUNTIME state, as opposed to agent_settings' operator
// CONFIG (migration 0058, see agent-settings.ts's header for the
// settings-vs-state distinction). Same no-tenant-knowledge shape as
// agent-settings.ts: the caller resolves and passes tenant_id, this module
// just stores what it's told.

import { dbx } from './facade.js'

export const AGENT_STATE_KEYS = [
  'gate_run_state',
  'kanban_audit_last_audit_at',
  'blackboard_hygiene_nudges',
  'blackboard_hygiene_last_sweep',
] as const

export type AgentStateKey = (typeof AGENT_STATE_KEYS)[number]

export interface AgentStateRow {
  agent_id: string
  state_key: AgentStateKey
  state_value: string
  tenant_id: string
  updated_at: number
}

const SELECT_COLUMNS = 'agent_id, state_key, state_value, tenant_id, updated_at'

const SELECT_ONE = `SELECT ${SELECT_COLUMNS} FROM agent_state WHERE agent_id = ? AND state_key = ?`

const UPSERT = `
    INSERT INTO agent_state (agent_id, state_key, state_value, tenant_id, updated_at)
    VALUES (?, ?, ?, ?, unixepoch())
    ON CONFLICT(agent_id, state_key) DO UPDATE SET
      state_value = excluded.state_value,
      updated_at = excluded.updated_at
  `

// The first module on the async db facade (the pilot of the migration): both operations go through `dbx` and return
// a Promise. Read-modify-write over the two calls is NOT atomic (another caller can run between them): the
// only RMW user today is the context restart gate, which runs one sweep timer per agent, so there is no
// concurrent run for the same agent.
export function getAgentState(agentId: string, key: AgentStateKey): Promise<AgentStateRow | undefined> {
  return dbx.get<AgentStateRow>(SELECT_ONE, agentId, key)
}

/** Upsert one agent's state. `tenantId` defaults to 'default' for callers
 *  with no tenant context (tests, scripts, or -- for this table's current
 *  sole consumer -- an internal runner with no per-request tenant at all). */
export async function setAgentState(agentId: string, key: AgentStateKey, value: unknown, tenantId = 'default'): Promise<void> {
  await dbx.run(UPSERT, agentId, key, JSON.stringify(value), tenantId)
}
