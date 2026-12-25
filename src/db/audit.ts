// Split from the former monolithic src/db.ts (see db/index.ts for the
// re-export surface and boot orchestration).

import { logger } from '../logger.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { dbx, dbxDialect, type SqlOps } from './facade.js'
import { advisoryKeyOf, advisoryLockKeyed, epochLocalDate, epochLocalMonth, searchNoCase } from './dialect.js'
import { likeContains } from './like.js'
import { upsertOtelSpan } from './observability.js'
import { dashboardUserTenant, resolveWriteTenant } from './write-tenant.js'
import { callerTraceId, currentTraceColumns, D2_JOBS, runAs } from './context.js'

// mcp__<server>__<tool> -- split into (server, tool) for the OTel span
// attributes. Split on the FIRST "__" so a server name that itself contains
// underscores (e.g. mcp__plugin_telegram_telegram__reply) still keeps its
// full name in mcp_server. Non-MCP tool names (Bash, Read, ...) don't match
// and get neither attribute. Moved here (was private to
// web/routes/tool-log.ts) because logToolCall is now the sole tool.call
// span writer -- see the retirement of tool_call_log in favor of otel_spans.
function mcpServerAndToolFromToolName(toolName: string): { server: string; tool: string } | undefined {
  const m = toolName.match(/^mcp__([^_].*?)__(.+)$/)
  return m ? { server: m[1], tool: m[2] } : undefined
}

// tool_call_log has been retired in favor of otel_spans: this now writes a
// closed `tool.<name>` OTel span directly (trace_id = session_id, span_id =
// the CC-native tool_use_id) instead of a separate table row. A missing
// traceId or agentId means the call can't be correlated or attributed, and
// otel_spans requires both (agent_id is NOT NULL, span_id is part of the
// primary key) -- such a call is logged and dropped rather than stored, a
// deliberate behavior change from the old table (which accepted nulls).
export async function logToolCall(
  sessionId: string,
  toolName: string,
  inputSummary: string | null,
  success = true,
  agentId: string | null = null,
  traceId: string | null = null,
  durationMs: number | null = null,
): Promise<void> {
  if (!traceId || !agentId) {
    logger.warn({ sessionId, toolName, traceId, agentId }, 'logToolCall: missing trace_id or agent_id, skipping tool.call span')
    return
  }
  const endMs = Date.now()
  const startMs = typeof durationMs === 'number' ? endMs - durationMs : endMs
  const mcp = mcpServerAndToolFromToolName(toolName)
  await upsertOtelSpan({
    trace_id: sessionId,
    span_id: traceId,
    parent_span_id: null,
    agent_id: agentId,
    operation: `tool.${toolName}`,
    start_ms: startMs,
    end_ms: endMs,
    status: success ? 'ok' : 'error',
    attributes: JSON.stringify({
      tool_name: toolName,
      ...(inputSummary ? { input_summary: inputSummary } : {}),
      ...(mcp ? { mcp_server: mcp.server, mcp_tool: mcp.tool } : {}),
    }),
  })
}

// Shape kept for compatibility with existing readers/consumers even though
// the backing store is now otel_spans, not tool_call_log.
export interface ToolCallLogRow {
  id: number
  session_id: string
  tool_name: string
  input_summary: string | null
  success: number
  created_at: number
  agent_id: string | null
  trace_id: string | null
  duration_ms: number | null
}

export interface WorkflowCandidate {
  session_id: string
  tool_calls: ToolCallLogRow[]
  start_ts: number
  end_ts: number
  duration_minutes: number
}

interface OtelSpanRow {
  trace_id: string
  span_id: string
  agent_id: string
  operation: string
  start_ms: number
  end_ms: number | null
  status: string
  attributes: string | null
}

function toolCallRowFromSpan(span: OtelSpanRow, id: number): ToolCallLogRow {
  let attrs: { tool_name?: string; input_summary?: string } = {}
  try { attrs = span.attributes ? JSON.parse(span.attributes) : {} } catch { /* malformed attributes -- treat as empty */ }
  return {
    id,
    session_id: span.trace_id,
    tool_name: attrs.tool_name ?? span.operation.replace(/^tool\./, ''),
    input_summary: attrs.input_summary ?? null,
    success: span.status === 'error' ? 0 : 1,
    created_at: Math.floor(span.start_ms / 1000),
    agent_id: span.agent_id,
    trace_id: span.span_id,
    duration_ms: span.end_ms != null ? span.end_ms - span.start_ms : null,
  }
}

/** The column that orders otel_spans by insertion: SQLite's rowid, the identity column on PostgreSQL (which has no rowid). */
export const spanInsertionColumn = (): string => (dbxDialect() === 'pg' ? 'seq' : 'rowid')

export async function getRecentToolCalls(sinceSecs: number): Promise<ToolCallLogRow[]> {
  const cutoffMs = Date.now() - sinceSecs * 1000
  // Ordered by the insertion order of the row, not the derived start_ms:
  // start_ms is computed as end_ms - duration_ms, so two calls logged a
  // millisecond apart with very different durations can invert on start_ms
  // alone. The rowid (SQLite) or the identity column seq (PostgreSQL, the table
  // has no rowid) matches the old tool_call_log's autoincrement-id ordering,
  // which is what callers actually rely on (calls in the order they happened).
  const insertionOrder = spanInsertionColumn()
  const rows = await dbx.all<OtelSpanRow>(`SELECT trace_id, span_id, agent_id, operation, start_ms, end_ms, status, attributes
       FROM otel_spans
      WHERE operation LIKE 'tool.%' AND start_ms >= ?
      ORDER BY ${insertionOrder} ASC`, cutoffMs)
  return rows.map((row, i) => toolCallRowFromSpan(row, i))
}

export async function analyzeWorkflowCandidates(sinceSecs = 3600, minToolCalls = 5, gapSecs = 300): Promise<WorkflowCandidate[]> {
  const calls = await getRecentToolCalls(sinceSecs)
  if (calls.length === 0) return []

  // Group by session_id, then split by time gaps > gapSecs
  const bySession: Map<string, ToolCallLogRow[]> = new Map()
  for (const c of calls) {
    if (!bySession.has(c.session_id)) bySession.set(c.session_id, [])
    bySession.get(c.session_id)!.push(c)
  }

  const candidates: WorkflowCandidate[] = []
  for (const [sessionId, sessionCalls] of bySession) {
    // Split into chunks by time gap
    const chunks: ToolCallLogRow[][] = []
    let current: ToolCallLogRow[] = [sessionCalls[0]]
    for (let i = 1; i < sessionCalls.length; i++) {
      if (sessionCalls[i].created_at - sessionCalls[i - 1].created_at > gapSecs) {
        chunks.push(current)
        current = []
      }
      current.push(sessionCalls[i])
    }
    chunks.push(current)

    for (const chunk of chunks) {
      if (chunk.length >= minToolCalls) {
        candidates.push({
          session_id: sessionId,
          tool_calls: chunk,
          start_ts: chunk[0].created_at,
          end_ts: chunk[chunk.length - 1].created_at,
          duration_minutes: Math.round((chunk[chunk.length - 1].created_at - chunk[0].created_at) / 60),
        })
      }
    }
  }

  return candidates
}

export type SkillUsageTrigger = 'tool_call' | 'skill_read'
// What a client (the capture hook) may post. 'schedule' is written by the schedule runner only, never accepted by the route.
export type ClientSkillUsageSource = 'skill_tool' | 'read_tool' | 'bash_read' | 'bash_script' | 'api_read' | 'slash'
export type SkillUsageSource = ClientSkillUsageSource | 'schedule'

// The trigger_type each source maps to: skill_tool and slash invoke a skill, every other path reads the
// skill's files. The route rejects a pair that disagrees, so the legacy values derived below stay coherent.
export const SKILL_USAGE_SOURCES: Record<ClientSkillUsageSource, SkillUsageTrigger> = {
  skill_tool: 'tool_call',
  read_tool: 'skill_read',
  bash_read: 'skill_read',
  bash_script: 'skill_read',
  api_read: 'skill_read',
  slash: 'tool_call',
}

// Rows written before the source column existed (and by a not-yet-restarted old hook) carry NULL.
const LEGACY_SOURCE_SQL = "CASE trigger_type WHEN 'tool_call' THEN 'skill_tool' ELSE 'read_tool' END"

// A repeat of the same (agent, skill, session, source) inside this window is one use, not many: a skill
// script run ten times in a loop must not inflate the 30-day counter the dream-engine prunes by.
export const SKILL_USAGE_DEDUP_SECS = 60

export interface SkillUsageRow {
  id: number
  agent_id: string
  skill_name: string
  trigger_type: SkillUsageTrigger
  session_id: string | null
  created_at: number
  source: SkillUsageSource
}

export interface SkillUsageStatRow {
  skill_name: string
  call_count: number
  read_count: number
  total_count: number
  agent_count: number
  last_used_at: number
}

// Returns true when a row was written, false when the 60 s dedup swallowed it. A missing source (an old
// hook) is stored as NULL but deduped under its derived legacy value, so the Skill-tool row and the
// SKILL.md-read row of one invocation (different triggers) never swallow each other.
export async function logSkillUsage(
  agentId: string,
  skillName: string,
  triggerType: SkillUsageTrigger,
  sessionId?: string | null,
  source?: SkillUsageSource | null,
  // A writer that already knows whose work this is (a scheduled task) stamps the row with it; others leave it out.
  rowTenantId?: string,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000)
  const effectiveSource = source ?? (triggerType === 'tool_call' ? 'skill_tool' : 'read_tool')
  // The tenant is resolved first: the dedup check and the insert are ONE statement. As a SELECT followed by an
  // INSERT with an await between them, two concurrent calls for the same invocation both saw no row and both
  // wrote one (the sync driver made that sequence atomic before the facade).
  const tenantId = rowTenantId ?? await resolveWriteTenant(agentId)
  // A missing session is matched with IS NULL and a given one with =, chosen when the SQL is built: the SQLite-only
  // `session_id IS ?` is a syntax error on PostgreSQL.
  const sessionCond = sessionId == null ? 'session_id IS NULL' : 'session_id = ?'
  // The (agent, skill) lock is the first statement of one transaction, then the same single INSERT ... WHERE NOT EXISTS: on
  // PostgreSQL two overlapping calls for one invocation would otherwise both see no row (READ COMMITTED) and both insert.
  // No unique index can express the sliding window, so the lock is what serializes them; the statement is unchanged.
  const lock = advisoryLockKeyed('skill-usage:', advisoryKeyOf(agentId, skillName))
  const res = await dbx.tx(async (tx) => {
    if (lock) await tx.run(lock.sql, ...lock.params)
    return tx.run(`INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at, source, tenant_id)
     SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM skill_usage
         WHERE agent_id = ? AND skill_name = ? AND ${sessionCond} AND created_at >= ?
           AND COALESCE(source, ${LEGACY_SOURCE_SQL}) = ?)`,
      agentId, skillName, triggerType, sessionId ?? null, now, source ?? null, tenantId,
      agentId, skillName, ...(sessionId == null ? [] : [sessionId]), now - SKILL_USAGE_DEDUP_SECS, effectiveSource)
  })
  return res.changes > 0
}

export async function getSkillUsageRows(opts: {
  since?: number
  agentId?: string
  skillName?: string
  limit?: number
}): Promise<SkillUsageRow[]> {
  const { since, agentId, skillName, limit = 500 } = opts
  const cutoff = since ? Math.floor(Date.now() / 1000) - since : 0
  const conditions: string[] = ['created_at >= ?']
  const params: unknown[] = [cutoff]
  if (agentId) { conditions.push('agent_id = ?'); params.push(agentId) }
  if (skillName) { conditions.push('skill_name = ?'); params.push(skillName) }
  params.push(limit)
  return dbx.all<SkillUsageRow>(`SELECT id, agent_id, skill_name, trigger_type, session_id, created_at,
            COALESCE(source, ${LEGACY_SOURCE_SQL}) AS source
     FROM skill_usage WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`, ...params)
}

export async function getSkillUsageStats(sinceSecs?: number): Promise<SkillUsageStatRow[]> {
  const cutoff = sinceSecs ? Math.floor(Date.now() / 1000) - sinceSecs : 0
  return dbx.all<SkillUsageStatRow>(`
    SELECT
      skill_name,
      SUM(CASE WHEN trigger_type = 'tool_call' THEN 1 ELSE 0 END) AS call_count,
      SUM(CASE WHEN trigger_type = 'skill_read' THEN 1 ELSE 0 END) AS read_count,
      COUNT(*) AS total_count,
      COUNT(DISTINCT agent_id) AS agent_count,
      MAX(created_at) AS last_used_at
    FROM skill_usage
    WHERE created_at >= ?
    GROUP BY skill_name
    ORDER BY total_count DESC
  `, cutoff)
}

export interface SkillUsageSummaryRow {
  skill_name: string
  last_used_at: number
  total_count: number
  count_30d: number
  count_90d: number
}

export async function getSkillUsageSummary(): Promise<SkillUsageSummaryRow[]> {
  const now = Math.floor(Date.now() / 1000)
  const cutoff30 = now - 30 * 86400
  const cutoff90 = now - 90 * 86400
  return dbx.all<SkillUsageSummaryRow>(`
    SELECT
      skill_name,
      MAX(created_at) AS last_used_at,
      COUNT(*) AS total_count,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS count_30d,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS count_90d
    FROM skill_usage
    GROUP BY skill_name
    ORDER BY last_used_at DESC
  `, cutoff30, cutoff90)
}

// Migration 0037 describes this table as deny-only. It never was, in practice,
// and is not today: the injection-detection gate and (since the PreToolUse gates
// count themselves, scripts/hooks/gate_audit_lib.py) secret-read-gate,
// email-approval-gate, outgoing-copy-gate and tenant-skill-gate write 'deny'
// rows; destructive-gate and auth-admin-gate post theirs through the API;
// browser-content-notice writes 'allow' rows; 'handoff' was added for the
// context watchdog's proactive-compaction rows; and 'allow' had a second
// producer (the retired context-compact-monitor.sh's PreCompact rows).
// An allow RATE has no row per call: gate_decision_counts (migration 0083)
// holds the running count per gate and verdict.
// trigger_source (migration 0038) names which of those two producers wrote
// a given handoff/PreCompact row directly, instead of leaving it to be
// inferred from the hook_type+verdict combination.

export interface HookAuditLogEntry {
  id: number
  ts: number
  agent_id: string | null
  hook_type: 'PreToolUse' | 'PostToolUse' | 'PreCompact' | 'Stop'
  verdict: 'allow' | 'deny' | 'defer' | 'handoff'
  tool_name: string | null
  content_hash: string | null
  reason: string | null
  session_id: string | null
  trigger_source: 'watchdog' | 'compact-monitor' | null
}

export async function insertHookAuditLog(entry: {
  agent_id?: string | null
  hook_type: string
  verdict: string
  tool_name?: string | null
  content_hash?: string | null
  reason?: string | null
  session_id?: string | null
  trigger_source?: string | null
  /**
   * The trace a hook script names for the row: the raw Claude session id, the same string otel_spans.trace_id holds for
   * that session's work (D1). It comes from outside the server, so it passes callerTraceId: a `w3c-` value or anything
   * that is not an id is dropped, and the row then carries the server's own trace (the request) instead.
   */
  trace_id?: string | null
}): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  // A named session trace has no server span of its own: the request span of this very POST belongs to another trace.
  const named = callerTraceId(entry.trace_id)
  const [traceId, spanId] = named ? [named, null] : currentTraceColumns()
  await dbx.run('INSERT INTO hook_audit_log (ts, agent_id, hook_type, verdict, tool_name, content_hash, reason, session_id, trigger_source, tenant_id, trace_id, span_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', now,
    entry.agent_id ?? null,
    entry.hook_type,
    entry.verdict,
    entry.tool_name ?? null,
    entry.content_hash ?? null,
    entry.reason ?? null,
    entry.session_id ?? null,
    entry.trigger_source ?? null,
    await resolveWriteTenant(entry.agent_id),
    traceId,
    spanId,
  )
}

export async function listHookAuditLog(opts: {
  sinceSecs?: number
  verdict?: string
  agent_id?: string
  trigger_source?: string
  limit?: number
} = {}): Promise<HookAuditLogEntry[]> {
  const clauses: string[] = []
  const params: unknown[] = []

  const sinceSecs = opts.sinceSecs ?? 3600
  const cutoff = Math.floor(Date.now() / 1000) - sinceSecs
  clauses.push('ts >= ?')
  params.push(cutoff)

  if (opts.verdict) { clauses.push('verdict = ?'); params.push(opts.verdict) }
  if (opts.agent_id) { clauses.push('agent_id = ?'); params.push(opts.agent_id) }
  if (opts.trigger_source) { clauses.push('trigger_source = ?'); params.push(opts.trigger_source) }

  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000)
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  return dbx.all<HookAuditLogEntry>(`SELECT * FROM hook_audit_log ${where} ORDER BY ts DESC LIMIT ?`, ...params, limit)
}

/** Delete the hook audit rows older than the window; returns how many went. `ops` is the transaction the
 *  deletion belongs to (a caller that logs the deletion passes its own). */
export async function pruneHookAuditLog(olderThanSecs = 30 * 86400, ops: SqlOps = dbx): Promise<number> {
  const cutoff = Math.floor(Date.now() / 1000) - olderThanSecs
  return (await ops.run('DELETE FROM hook_audit_log WHERE ts < ?', cutoff)).changes
}

// otel_spans.start_ms is milliseconds (unlike every other audit table's
// second-resolution created_at/ts), so the cutoff and default window are
// both computed in ms here to avoid an off-by-1000x prune.
export async function pruneOtelSpans(olderThanMs = 30 * 86400000, ops: SqlOps = dbx, nowMs: number = Date.now()): Promise<number> {
  const cutoff = nowMs - olderThanMs
  return (await ops.run('DELETE FROM otel_spans WHERE start_ms < ?', cutoff)).changes
}

// Pass null for oldValue/newValue when the registry entry is secret:true --
// this keeps secret values out of the audit trail entirely rather than
// relying on a UI to not display them.
//
// The row is written in its own named system job (see D2_JOBS.configChangeWrite): the table is privileged-only, and
// this is the record of a change the caller has already decided on and made, so it must not depend on who made it.
export async function logConfigChange(
  key: string,
  oldValue: string | number | null,
  newValue: string | number | null,
  actor: string,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  await runAs.system(D2_JOBS.configChangeWrite, () => dbx.run('INSERT INTO config_change_log (key, old_value, new_value, actor, created_at, trace_id, span_id) VALUES (?, ?, ?, ?, ?, ?, ?)', key, oldValue === null ? null : String(oldValue), newValue === null ? null : String(newValue), actor, now, ...currentTraceColumns()))
}

// Newest journalled value for one key, or undefined when the key was never journalled. The same
// created_at/id ordering as getRecentConfigChanges: two saves in one second still resolve to the later one.
export async function getLastConfigChangeValue(key: string): Promise<string | null | undefined> {
  const row = (await dbx.get('SELECT new_value FROM config_change_log WHERE key = ? ORDER BY created_at DESC, id DESC LIMIT 1', key)) as
    | { new_value: string | null }
    | undefined
  return row === undefined ? undefined : row.new_value
}

export interface ConfigChangeLogRow {
  id: number
  key: string
  old_value: string | null
  new_value: string | null
  actor: string
  created_at: number
}

export async function getRecentConfigChanges(limit = 200): Promise<ConfigChangeLogRow[]> {
  // id DESC as a tiebreaker: created_at has 1-second resolution, so two
  // saves in the same second would otherwise sort arbitrarily.
  return dbx.all<ConfigChangeLogRow>('SELECT * FROM config_change_log ORDER BY created_at DESC, id DESC LIMIT ?', limit)
}

export interface StoreFileAuditRow {
  id: number
  rel_path: string
  event_type: string
  is_sensitive: number
  file_size: number | null
  agent: string | null
  created_at: number
}

/** The actor name the dashboard's own routes use for the store writes they announce. */
export const STORE_DASHBOARD_ACTOR = 'dashboard'

export async function logStoreFileEvent(
  relPath: string,
  eventType: string,
  isSensitive: number,
  fileSize: number | null,
  agent: string | null = null,
  tenantId?: string | null,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000)
  // The store holds fleet files (configs, logs, handoffs); a file is a tenant's only when the route
  // that wrote it says so. An explicit tenantId wins, null included (fleet scope). Without one the
  // actor is read as an agent id, but 'dashboard' is the dashboard itself, not an agent: it must not
  // fall into 'default'. A direct write nobody announced has no actor and stays NULL.
  const tenant = tenantId !== undefined
    ? tenantId
    : agent === null || agent === STORE_DASHBOARD_ACTOR ? null : await resolveWriteTenant(agent)
  await dbx.run('INSERT INTO store_file_audit (rel_path, event_type, is_sensitive, file_size, agent, created_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)', relPath, eventType, isSensitive, fileSize, agent, now, tenant)
}

export async function getRecentStoreFileEvents(limit = 200): Promise<StoreFileAuditRow[]> {
  return dbx.all<StoreFileAuditRow>('SELECT * FROM store_file_audit ORDER BY created_at DESC, id DESC LIMIT ?', limit)
}

export type AuditSource = 'config' | 'idea' | 'store' | 'diary' | 'agent' | 'hook'

export interface AuditLogEntry {
  id: number
  source: AuditSource
  created_at: number
  actor?: string
  // config
  key?: string
  old_value?: string | null
  new_value?: string | null
  // idea
  idea_id?: string
  from_status?: string | null
  to_status?: string
  note?: string | null
  // store
  rel_path?: string
  event_type?: string
  is_sensitive?: number
  file_size?: number | null
  // diary (daily_logs + memories)
  agent_id?: string
  content?: string
  category?: string
  keywords?: string
  entry_type?: 'log' | 'memory'
  // agent
  entity?: string
  action?: string
  entity_id?: string
  detail?: string
  // hook (hook_audit_log -- shares agent_id above for the acting agent)
  hook_type?: string
  verdict?: string
  tool_name?: string | null
  content_hash?: string | null
  reason?: string | null
  session_id?: string | null
  // trace (config, agent and hook rows): the request or message whose work wrote the row; null for a row written before
  // the columns existed or outside a traced context
  trace_id?: string | null
  span_id?: string | null
}

export interface AgentAuditLogRow {
  id: number
  agent_id: string
  entity: string
  action: string
  entity_id: string | null
  detail: string | null
  created_at: number
  trace_id?: string | null
  span_id?: string | null
}

export async function writeAgentAuditLog(opts: {
  agent_id: string
  entity: 'memory' | 'kanban' | 'idea' | 'message' | 'agent' | 'blackboard' | 'approval' | 'schedule' | 'skill' | 'system' | 'boot'
  action: 'create' | 'update' | 'delete' | 'retention_prune' | 'pii_scrub_bypass' | 'pii_scrub_attempt_denied' | 'reserved_marker_denied' | 'skip_not_live' | 'timeout_sweep' | 'mass_skip' | 'skip_tenant_mismatch' | 'skip_author_inactive' | 'skip_author_unverifiable' | 'author_gate_shadow' | 'review_requested' | 'activate' | 'adopt' | 'toggle' | 'retarget' | 'envelope_hash_mismatch' | 'consume' | 'create_refused' | 'requeue' | 'sender_route_checked' | 'inflight_restored_unverified' | 'context_downgrade' | 'boot'
  entity_id?: string | number | null
  detail?: Record<string, unknown> | null
  /** A tenant the caller already resolved (a writer inside a transaction cannot look it up on the facade there);
   *  undefined resolves it from the agent, null is written as the unknown tenant. */
  tenant_id?: string | null
}, ops: SqlOps = dbx): Promise<void> {
  // `ops` is the transaction the row belongs to when the caller writes it inside one (the retention prune journal does);
  // the default is the facade, which every other caller keeps using. A caller inside a transaction also passes
  // `tenant_id`, so the tenant lookup below never runs on the facade there.
  await ops.run('INSERT INTO agent_audit_log (agent_id, entity, action, entity_id, detail, tenant_id, trace_id, span_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', opts.agent_id,
    opts.entity,
    opts.action,
    opts.entity_id != null ? String(opts.entity_id) : null,
    opts.detail != null ? JSON.stringify(opts.detail) : null,
    opts.tenant_id !== undefined ? opts.tenant_id : await resolveWriteTenant(opts.agent_id),
    ...currentTraceColumns(),
  )
}

/** One stored sender-routing verdict, as the audit log has it: the id and the stored detail text, not parsed. */
export interface SenderRouteCheckRow {
  id: number
  entity_id: string | null
  detail: string | null
  created_at: number
}

/**
 * The sender-routing verdicts (`sender_route_checked`) written at or after `sinceSecs`, newest first, at most
 * `maxRows` of them. `truncated` is true when the window held more: the rows returned are then the NEWEST `maxRows`
 * and the oldest ones are missing. One bounded SELECT with plain columns; reading the detail (JSON) and counting is
 * the caller's work in code, so the query needs no JSON function of the database and ports as it is.
 *
 * Cost note: the index that serves it is (entity, created_at); the action filter comes after it. While
 * `sender_route_checked` rows are a small share of the `message` rows, the read walks the `message` rows of the whole
 * window (up to 90 days), which can be many. It is an admin diagnostic, so that is accepted; the row limit bounds the
 * result, not the scan.
 */
export async function listSenderRouteChecks(sinceSecs: number, maxRows: number): Promise<{ rows: SenderRouteCheckRow[]; truncated: boolean }> {
  const fetched = await dbx.all<SenderRouteCheckRow>(
    `SELECT id, entity_id, detail, created_at FROM agent_audit_log
      WHERE entity = 'message' AND action = 'sender_route_checked' AND created_at >= ?
      ORDER BY id DESC LIMIT ?`,
    sinceSecs, maxRows + 1,
  )
  return fetched.length > maxRows ? { rows: fetched.slice(0, maxRows), truncated: true } : { rows: fetched, truncated: false }
}

export interface AuditLogQueryResult {
  entries: AuditLogEntry[]
  /** Total rows matching the filter across all active sources, independent
   *  of limit/offset -- lets the frontend paginator show "X-Y / total" and
   *  disable Next past the end, instead of guessing from a page's length. */
  total: number
}

async function countRows(table: string, whereSql: string, params: unknown[]): Promise<number> {
  return ((await dbx.get(`SELECT COUNT(*) AS n FROM ${table} ${whereSql}`, ...params)) as { n: number }).n
}

/** The audit sources whose table keeps a trace_id / span_id (migration 0088). */
export const AUDIT_TRACE_SOURCES: ReadonlySet<AuditSource> = new Set<AuditSource>(['config', 'agent', 'hook'])

export async function queryAuditLog(opts: {
  sources: AuditSource[]
  from?: number
  to?: number
  q?: string
  agent?: string
  /** Only the rows written in this trace. The sources without a trace column (idea, file audit, diary) are left out. */
  trace_id?: string
  limit: number
  /** Rows to skip in the final, merged+sorted result (default 0). */
  offset?: number
}): Promise<AuditLogQueryResult> {
  const { sources, from, to, q, agent, trace_id, limit, offset = 0 } = opts
  const all: AuditSource[] = ['config', 'idea', 'store', 'diary', 'agent', 'hook']
  // A trace lookup answers only from the sources that keep a trace: asking the others would mix in rows that can never match.
  const active = (sources.length > 0 ? sources : all).filter((s) => !trace_id || AUDIT_TRACE_SOURCES.has(s))

  // Offset-based pagination over a UNION of independently-sorted per-source
  // queries has no single index to page on: each source is asked for its
  // own top (offset + limit) rows -- not just limit -- so that after all
  // sources are merged and re-sorted, the requested page is guaranteed to be
  // a contiguous slice of that merged window rather than missing rows a
  // later-fetched source would have out-ranked. `total` is a separate,
  // unlimited COUNT(*) per source (same WHERE, no LIMIT) so the frontend
  // knows the real page count instead of the previous behavior of reporting
  // the page's own length as "total".
  const fetchLimit = offset + limit

  const parts: AuditLogEntry[] = []
  let total = 0

  if (active.includes('config')) {
    let whereSql = 'WHERE 1=1'
    const params: unknown[] = []
    if (from) { whereSql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { whereSql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { whereSql += ` AND (${searchNoCase('key', '?')} OR ${searchNoCase('old_value', '?')} OR ${searchNoCase('new_value', '?')} OR ${searchNoCase('actor', '?')})`; const p = likeContains(q); params.push(p, p, p, p) }
    if (trace_id) { whereSql += ' AND trace_id = ?'; params.push(trace_id) }
    const rows = await dbx.all<ConfigChangeLogRow>(`SELECT id, key, old_value, new_value, actor, created_at, trace_id, span_id FROM config_change_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, fetchLimit)
    for (const r of rows) parts.push({ ...r, source: 'config' })
    total += await countRows('config_change_log', whereSql, params)
  }

  if (active.includes('idea')) {
    let whereSql = 'WHERE 1=1'
    const params: unknown[] = []
    if (from) { whereSql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { whereSql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { whereSql += ` AND (${searchNoCase('idea_id', '?')} OR ${searchNoCase('to_status', '?')} OR ${searchNoCase('note', '?')} OR ${searchNoCase('actor', '?')})`; const p = likeContains(q); params.push(p, p, p, p) }
    const rows = (await dbx.all(`SELECT id, idea_id, from_status, to_status, actor, note, created_at FROM idea_status_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, fetchLimit)) as Array<{ id: number; idea_id: string; from_status: string | null; to_status: string; actor: string; note: string | null; created_at: number }>
    for (const r of rows) parts.push({ ...r, source: 'idea' })
    total += await countRows('idea_status_log', whereSql, params)
  }

  if (active.includes('store')) {
    let whereSql = 'WHERE 1=1'
    const params: unknown[] = []
    if (from) { whereSql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { whereSql += ' AND created_at <= ?'; params.push(to) }
    if (agent) { whereSql += ' AND agent = ?'; params.push(agent) }
    if (q)    { whereSql += ` AND (${searchNoCase('rel_path', '?')} OR ${searchNoCase('agent', '?')})`; const p = likeContains(q); params.push(p, p) }
    const rows = await dbx.all<StoreFileAuditRow>(`SELECT id, rel_path, event_type, is_sensitive, file_size, agent, created_at FROM store_file_audit ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, fetchLimit)
    for (const r of rows) parts.push({ ...r, source: 'store' })
    total += await countRows('store_file_audit', whereSql, params)
  }

  if (active.includes('diary')) {
    // daily_logs
    let logWhereSql = 'WHERE 1=1'
    const logParams: unknown[] = []
    if (from)  { logWhereSql += ' AND created_at >= ?'; logParams.push(from) }
    if (to)    { logWhereSql += ' AND created_at <= ?'; logParams.push(to) }
    if (agent) { logWhereSql += ' AND agent_id = ?'; logParams.push(agent) }
    if (q)     { logWhereSql += ` AND ${searchNoCase('content', '?')}`; logParams.push(likeContains(q)) }
    const logRows = (await dbx.all(`SELECT id, agent_id, content, created_at FROM daily_logs ${logWhereSql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...logParams, fetchLimit)) as Array<{ id: number; agent_id: string; content: string; created_at: number }>
    for (const r of logRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, entry_type: 'log' })
    total += await countRows('daily_logs', logWhereSql, logParams)

    // memories
    let memWhereSql = 'WHERE 1=1'
    const memParams: unknown[] = []
    if (from)  { memWhereSql += ' AND created_at >= ?'; memParams.push(from) }
    if (to)    { memWhereSql += ' AND created_at <= ?'; memParams.push(to) }
    if (agent) { memWhereSql += ' AND agent_id = ?'; memParams.push(agent) }
    if (q)     { memWhereSql += ` AND (${searchNoCase('content', '?')} OR ${searchNoCase('keywords', '?')})`; memParams.push(likeContains(q), likeContains(q)) }
    const memRows = (await dbx.all(`SELECT id, agent_id, content, category, keywords, created_at FROM memories ${memWhereSql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...memParams, fetchLimit)) as Array<{ id: number; agent_id: string; content: string; category: string; keywords: string | null; created_at: number }>
    for (const r of memRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, category: r.category, keywords: r.keywords ?? undefined, entry_type: 'memory' })
    total += await countRows('memories', memWhereSql, memParams)
  }

  if (active.includes('agent')) {
    let whereSql = 'WHERE 1=1'
    const params: unknown[] = []
    if (from)  { whereSql += ' AND created_at >= ?'; params.push(from) }
    if (to)    { whereSql += ' AND created_at <= ?'; params.push(to) }
    if (agent) { whereSql += ' AND agent_id = ?'; params.push(agent) }
    if (q)     { whereSql += ` AND (${searchNoCase('agent_id', '?')} OR ${searchNoCase('entity', '?')} OR ${searchNoCase('action', '?')} OR ${searchNoCase('detail', '?')})`; const p = likeContains(q); params.push(p, p, p, p) }
    if (trace_id) { whereSql += ' AND trace_id = ?'; params.push(trace_id) }
    const rows = await dbx.all<AgentAuditLogRow>(`SELECT id, agent_id, entity, action, entity_id, detail, created_at, trace_id, span_id FROM agent_audit_log ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?`, ...params, fetchLimit)
    for (const r of rows) parts.push({
      id: r.id, source: 'agent', created_at: r.created_at,
      agent_id: r.agent_id, entity: r.entity, action: r.action,
      entity_id: r.entity_id ?? undefined, detail: r.detail ?? undefined,
      trace_id: r.trace_id ?? null, span_id: r.span_id ?? null,
    })
    total += await countRows('agent_audit_log', whereSql, params)
  }

  // hook_audit_log uses its own `ts` column name (not created_at) -- aliased
  // below so it merges into the same AuditLogEntry.created_at field as every
  // other source. The count query still filters on the real `ts` column.
  if (active.includes('hook')) {
    let whereSql = 'WHERE 1=1'
    const params: unknown[] = []
    if (from)  { whereSql += ' AND ts >= ?'; params.push(from) }
    if (to)    { whereSql += ' AND ts <= ?'; params.push(to) }
    if (agent) { whereSql += ' AND agent_id = ?'; params.push(agent) }
    if (q)     { whereSql += ` AND (${searchNoCase('agent_id', '?')} OR ${searchNoCase('hook_type', '?')} OR ${searchNoCase('verdict', '?')} OR ${searchNoCase('tool_name', '?')} OR ${searchNoCase('reason', '?')})`; const p = likeContains(q); params.push(p, p, p, p, p) }
    if (trace_id) { whereSql += ' AND trace_id = ?'; params.push(trace_id) }
    const rows = (await dbx.all(`SELECT id, agent_id, hook_type, verdict, tool_name, content_hash, reason, session_id, trace_id, span_id, ts AS created_at FROM hook_audit_log ${whereSql} ORDER BY ts DESC, id DESC LIMIT ?`, ...params, fetchLimit)) as Array<{
      id: number; agent_id: string | null; hook_type: string; verdict: string
      tool_name: string | null; content_hash: string | null; reason: string | null
      session_id: string | null; trace_id: string | null; span_id: string | null; created_at: number
    }>
    for (const r of rows) parts.push({
      id: r.id, source: 'hook', created_at: r.created_at,
      agent_id: r.agent_id ?? undefined, hook_type: r.hook_type, verdict: r.verdict,
      tool_name: r.tool_name, content_hash: r.content_hash, reason: r.reason, session_id: r.session_id,
      trace_id: r.trace_id, span_id: r.span_id,
    })
    total += await countRows('hook_audit_log', whereSql, params)
  }

  // Merge and sort by created_at DESC, then id DESC as tiebreaker, then slice
  // out the requested page.
  parts.sort((a, b) => b.created_at - a.created_at || (b.id ?? 0) - (a.id ?? 0))
  return { entries: parts.slice(offset, offset + limit), total }
}

/** What one retention sweep removed, per table, with the cut it used. */
export interface AuditPruneResult {
  /** Rows deleted per table. */
  deleted: Record<string, number>
  deletedTotal: number
  /** The audit tables' window and cut (epoch seconds). */
  cutoffDays: number
  cutoffTs: number
  /** The approval_events window and cut (epoch seconds): its own knob, APPROVAL_EVENTS_RETENTION_DAYS. */
  approvalCutoffDays: number
  approvalCutoffTs: number
  /** The span table's own window and cut (epoch milliseconds). */
  otelCutoffDays: number
  otelCutoffMs: number
  /** Spans the cut removed that had not been exported (counted before the delete, in the same transaction). */
  unexportedDeleted: number
  /** OTEL_EXPORT_ENABLED at the time of the sweep: with the export off, every deleted span counts as unexported. */
  exportEnabled: boolean
  /**
   * Rows the cut removed from a table the OTLP log export reads by cursor (approval_events) that the cursor had not
   * yet passed, so they were never exported as log records (counted before the delete, same transaction; a source
   * without a cursor row counts every deleted row). The span table's equivalent is `unexportedDeleted`.
   */
  unexportedLogsDeleted: Record<string, number>
}

/** Who ran a retention prune and how, for the journal row. */
export interface PruneActor { agentId: string; trigger: 'sweep' | 'manual'; actorKind?: string }

// The journal row of a prune. It is written AFTER the deletes, so a prune never removes its own record (the row
// itself then lives for the audit window like any other); tenant NULL: the cut is global, not a tenant's.
// `tx` is the transaction of the prune: the row is part of it ("no deletion without its record"), so it is written on
// the transaction handle, not on the facade. Both callers run inside a transaction; the parameter is required so a
// future caller cannot forget it.
async function writePruneJournal(actor: PruneActor, detail: Record<string, unknown>, tx: SqlOps): Promise<void> {
  await writeAgentAuditLog({
    agent_id: actor.agentId,
    entity: 'system',
    action: 'retention_prune',
    detail: { trigger: actor.trigger, ...(actor.actorKind ? { actor_kind: actor.actorKind } : {}), ...detail },
    tenant_id: null,
  }, tx)
}

// approval_events is the security journal of the approval flow and the OTLP log export reads it by cursor
// (otel_logs_export_state). It had no cleanup at all (only a tenant delete removed rows) and now has its OWN window,
// APPROVAL_EVENTS_RETENTION_DAYS (365 by default): a security journal outlives the 90-day operational audit tables.
// import_audit_log and restore_log stay on AUDIT_LOG_RETENTION_DAYS. kanban_card_events is NOT pruned on purpose
// (owner decision): the card timeline and the card token cost read it, so its data stays. Table names in the SQL
// below are fixed literals: a table name is never built from a variable.

// Prune the audit tables to AUDIT_LOG_RETENTION_DAYS, approval_events to APPROVAL_EVENTS_RETENTION_DAYS and the span
// table to OTEL_SPAN_RETENTION_DAYS. Called from the daily decay sweep so old entries do not accumulate indefinitely.
// The deletes, the count of the rows that were never exported and the journal row are ONE transaction: no deletion
// without its record, no record without the deletion. The row counts come from the statements themselves, not from
// a second query.
export async function pruneAuditLogs(): Promise<AuditPruneResult> {
  const retentionDays = Number(getEffectiveSettingValue('AUDIT_LOG_RETENTION_DAYS'))
  // The clock is read once: the audit cut and the approval cut are both derived from the same instant.
  const nowSec = Math.floor(Date.now() / 1000)
  const cutoff = nowSec - retentionDays * 86400
  // approval_events has its own window; the cut that counts the unexported rows is the SAME value the delete uses.
  const approvalRetentionDays = Number(getEffectiveSettingValue('APPROVAL_EVENTS_RETENTION_DAYS'))
  const approvalCutoff = nowSec - approvalRetentionDays * 86400
  // otel_spans has its own retention knob (OTEL_SPAN_RETENTION_DAYS, default
  // 30) rather than reusing AUDIT_LOG_RETENTION_DAYS -- spans are a much
  // higher-volume, shorter-lived trace record than the audit tables above.
  const otelRetentionDays = Number(getEffectiveSettingValue('OTEL_SPAN_RETENTION_DAYS'))
  const exportEnabled = getEffectiveSettingValue('OTEL_EXPORT_ENABLED') === '1'
  return dbx.tx(async (tx) => {
    const deleted: Record<string, number> = {}
    // The OTLP log sources read by cursor: count what the cursor has not passed BEFORE the delete, so the loss of a
    // stalled log export is visible in the journal row exactly as the loss of unexported spans is.
    const unexportedLogsDeleted: Record<string, number> = {
      approval_events: ((await tx.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM approval_events WHERE created_at < ?
           AND id > COALESCE((SELECT last_id FROM otel_logs_export_state WHERE source = 'approval_events'), 0)`, approvalCutoff,
      ))?.n) ?? 0,
    }
    for (const table of ['config_change_log', 'idea_status_log', 'store_file_audit', 'agent_audit_log']) {
      deleted[table] = (await tx.run(`DELETE FROM ${table} WHERE created_at < ?`, cutoff)).changes
    }
    // The security journal of the approval flow: its own, longer window (see above).
    deleted.approval_events = (await tx.run('DELETE FROM approval_events WHERE created_at < ?', approvalCutoff)).changes
    // The two tables whose time column is not called created_at.
    deleted.import_audit_log = (await tx.run('DELETE FROM import_audit_log WHERE run_at < ?', cutoff)).changes
    deleted.restore_log = (await tx.run('DELETE FROM restore_log WHERE restored_at < ?', cutoff)).changes
    // hook_audit_log had no automatic sweep at all -- pruneHookAuditLog() only
    // ever ran when POST /api/hook-audit/prune was called by hand. At ~1074
    // rows/day (one row per PreToolUse/PostToolUse/PreCompact/Stop verdict)
    // that leaked unbounded. Reuses the same AUDIT_LOG_RETENTION_DAYS setting
    // (already 90 days by default) rather than adding a second retention knob.
    deleted.hook_audit_log = await pruneHookAuditLog(retentionDays * 86400, tx)
    // The count and the delete must use the same cut, so the clock is read once and both get it.
    const nowMs = Date.now()
    const otelCutoffMs = nowMs - otelRetentionDays * 86400000
    const unexportedDeleted = ((await tx.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM otel_spans WHERE exported_at IS NULL AND start_ms < ?', otelCutoffMs,
    ))?.n) ?? 0
    deleted.otel_spans = await pruneOtelSpans(otelRetentionDays * 86400000, tx, nowMs)
    const deletedTotal = Object.values(deleted).reduce((a, b) => a + b, 0)
    const result: AuditPruneResult = {
      deleted, deletedTotal, cutoffDays: retentionDays, cutoffTs: cutoff,
      approvalCutoffDays: approvalRetentionDays, approvalCutoffTs: approvalCutoff,
      otelCutoffDays: otelRetentionDays, otelCutoffMs, unexportedDeleted, exportEnabled, unexportedLogsDeleted,
    }
    await writePruneJournal({ agentId: 'system', trigger: 'sweep' }, {
      tables: deleted, deleted_total: deletedTotal,
      cutoff_days: retentionDays, cutoff_ts: cutoff,
      approval_cutoff_days: approvalRetentionDays, approval_cutoff_ts: approvalCutoff,
      otel_cutoff_days: otelRetentionDays, otel_cutoff_ms: otelCutoffMs,
      unexported_deleted: unexportedDeleted, export_enabled: exportEnabled,
      unexported_logs_deleted: unexportedLogsDeleted,
    }, tx)
    return result
  }, { mode: 'immediate' })
}

/** The manual prune of the hook audit log (POST /api/hook-audit/prune), journaled with who asked: the delete and
 *  the row are one transaction. Returns the number of rows removed. */
export async function pruneHookAuditLogJournaled(olderThanSecs: number, actor: Omit<PruneActor, 'trigger'>): Promise<number> {
  return dbx.tx(async (tx) => {
    const removed = await pruneHookAuditLog(olderThanSecs, tx)
    await writePruneJournal({ ...actor, trigger: 'manual' }, {
      tables: { hook_audit_log: removed }, deleted_total: removed,
      cutoff_days: olderThanSecs / 86400, cutoff_ts: Math.floor(Date.now() / 1000) - olderThanSecs,
    }, tx)
    return removed
  }, { mode: 'immediate' })
}

export interface TokenUsagePruneResult {
  rawDeleted: number
  dailyUpserted: number
  monthlyUpserted: number
}

// Prune token_usage rows older than TOKEN_USAGE_RETENTION_DAYS. The table is the
// main DB-growth driver (one row per inbound token-log event); without aggregation
// it grows unbounded. Called from the daily decay sweep.
//
// Strategy: aggregate rows older than the raw window into token_usage_daily and
// token_usage_monthly (idempotent upserts) BEFORE deleting the raw rows, so
// billing/cost-audit history is never lost. The aggregator tables are then pruned
// to their own retention windows (daily: 1 year, monthly: 3 years).
//
// All five statements run in ONE transaction (`immediate`, on the handle): "the rollups are written, THEN the raw rows
// are deleted" is only guaranteed when they share a connection, and a failure of the delete (or of an aggregator
// retention delete) rolls the rollups back with it instead of leaving them half done. The settings are read BEFORE
// the transaction opens: they are not a database operation.
//
// `timestamp` is unix SECONDS.
export async function pruneTokenUsage(): Promise<TokenUsagePruneResult> {
  const rawRetentionDays    = Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS'))
  const dailyRetentionDays  = Number(getEffectiveSettingValue('TOKEN_USAGE_DAILY_RETENTION_DAYS'))
  const monthlyRetentionDays = Number(getEffectiveSettingValue('TOKEN_USAGE_MONTHLY_RETENTION_DAYS'))

  return dbx.tx((tx) => pruneTokenUsageOn(tx, rawRetentionDays, dailyRetentionDays, monthlyRetentionDays), { mode: 'immediate' })
}

async function pruneTokenUsageOn(
  ops: SqlOps,
  rawRetentionDays: number,
  dailyRetentionDays: number,
  monthlyRetentionDays: number,
): Promise<TokenUsagePruneResult> {
  const rawCutoff = Math.floor(Date.now() / 1000) - rawRetentionDays * 86400
  // The local day / month of a raw row, one text per engine (db/dialect.ts). Select list and GROUP BY must carry the same text.
  const rowDay = epochLocalDate('timestamp')
  const rowMonth = epochLocalMonth('timestamp')

  // 1. Daily rollup upsert (idempotent: ON CONFLICT overwrites with fresh aggregate).
  //    Runs only over rows that fall outside the raw retention window.
  const dailyResult = await ops.run(`
    INSERT INTO token_usage_daily
      (day, agent, model, input_tokens, output_tokens, cache_read_tokens,
       cache_creation_tokens, thinking_tokens, row_count, tenant_id)
    SELECT
      ${rowDay} AS day,
      agent,
      COALESCE(model, '') AS model,
      SUM(input_tokens),
      SUM(output_tokens),
      SUM(cache_read_tokens),
      SUM(cache_creation_tokens),
      SUM(thinking_tokens),
      COUNT(*),
      tenant_id
    FROM token_usage
    WHERE timestamp < ?
    GROUP BY ${rowDay}, agent, COALESCE(model, ''), tenant_id
    ON CONFLICT(day, agent, model, tenant_id) DO UPDATE SET
      input_tokens          = excluded.input_tokens,
      output_tokens         = excluded.output_tokens,
      cache_read_tokens     = excluded.cache_read_tokens,
      cache_creation_tokens = excluded.cache_creation_tokens,
      thinking_tokens       = excluded.thinking_tokens,
      row_count             = excluded.row_count
  `, rawCutoff)

  // 2. Monthly rollup upsert (idempotent).
  const monthlyResult = await ops.run(`
    INSERT INTO token_usage_monthly
      (month, agent, model, input_tokens, output_tokens, cache_read_tokens,
       cache_creation_tokens, thinking_tokens, session_count, row_count, tenant_id)
    SELECT
      ${rowMonth} AS month,
      agent,
      COALESCE(model, '') AS model,
      SUM(input_tokens),
      SUM(output_tokens),
      SUM(cache_read_tokens),
      SUM(cache_creation_tokens),
      SUM(thinking_tokens),
      COUNT(DISTINCT session_id),
      COUNT(*),
      tenant_id
    FROM token_usage
    WHERE timestamp < ?
    GROUP BY ${rowMonth}, agent, COALESCE(model, ''), tenant_id
    ON CONFLICT(month, agent, model, tenant_id) DO UPDATE SET
      input_tokens          = excluded.input_tokens,
      output_tokens         = excluded.output_tokens,
      cache_read_tokens     = excluded.cache_read_tokens,
      cache_creation_tokens = excluded.cache_creation_tokens,
      thinking_tokens       = excluded.thinking_tokens,
      session_count         = excluded.session_count,
      row_count             = excluded.row_count
  `, rawCutoff)

  // 3. Delete raw rows only after both rollups are written (same transaction: if this or step 4 fails, the rollups go too).
  const deleteResult = await ops.run('DELETE FROM token_usage WHERE timestamp < ?', rawCutoff)

  // 4. Prune the aggregator tables to their own retention windows.
  await ops.run(`DELETE FROM token_usage_daily WHERE day < ${epochLocalDate('?')}`, Math.floor(Date.now() / 1000) - dailyRetentionDays * 86400)

  await ops.run(`DELETE FROM token_usage_monthly WHERE month < ${epochLocalMonth('?')}`, Math.floor(Date.now() / 1000) - monthlyRetentionDays * 86400)

  return {
    rawDeleted:      deleteResult.changes,
    dailyUpserted:   dailyResult.changes,
    monthlyUpserted: monthlyResult.changes,
  }
}

// Each key is independent of any server -- one key may be assigned to many
// servers. The private key blob lives in the AES-256-GCM vault (vault.ts);
// only its id (vault_key_id) is stored here. public_key and fingerprint are
// safe to surface in the API; the private key never leaves the backend.

// ── RBAC shadow log (rbac_shadow_log) ────────────────────────────────
// Persistence and query only; the principal/permission resolution, the gate
// wiring and the prune throttle live in web/rbac-shadow-log.ts.

export type ShadowDecision = 'would-deny' | 'denied' | 'permitted'

export interface ShadowLogRow {
  id: number
  ts: number
  tenant_id: string | null
  principal_kind: string
  principal: string
  role: string
  method: string
  route: string
  permission: string
  decision: ShadowDecision
  reason: string
}

export interface ShadowLogFilter {
  decision?: ShadowDecision
  tenantId?: string
  principal?: string
  role?: string
  permission?: string
  /** Substring match on the route. */
  route?: string
  /** unix seconds, inclusive */
  from?: number
  /** unix seconds, exclusive */
  to?: number
  limit?: number
  offset?: number
}

export interface ShadowSummary {
  from: number | null
  to: number | null
  total: number
  by_decision: Record<ShadowDecision, number>
  /** Distinct (method, route, permission, role) shapes that would be / were denied, most frequent first. */
  top_denials: Array<{ method: string; route: string; permission: string; role: string; decision: ShadowDecision; count: number }>
  /** Callers behind the denials. */
  denied_principals: Array<{ principal_kind: string; principal: string; role: string; count: number }>
}

export const SHADOW_MAX_LIMIT = 500
export const SHADOW_DEFAULT_LIMIT = 100

const SHADOW_TOP_N = 20

export async function insertRbacShadowRow(row: {
  ts: number
  tenantId: string | null
  principalKind: string
  principal: string
  role: string
  method: string
  route: string
  permission: string
  decision: ShadowDecision
  reason: string
}): Promise<void> {
  await dbx.run(`INSERT INTO rbac_shadow_log
       (ts, tenant_id, principal_kind, principal, role, method, route, permission, decision, reason, trace_id, span_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row.ts, row.tenantId, row.principalKind, row.principal, row.role, row.method, row.route, row.permission, row.decision, row.reason, ...currentTraceColumns())
}

/** Deletes rows older than the cutoff (unix seconds). Returns the number removed. */
export async function deleteRbacShadowRowsBefore(cutoff: number): Promise<number> {
  return (await dbx.run('DELETE FROM rbac_shadow_log WHERE ts < ?', cutoff)).changes
}

function buildShadowWhere(f: ShadowLogFilter): { sql: string; params: unknown[] } {
  const clauses: string[] = []
  const params: unknown[] = []
  if (f.decision) { clauses.push('decision = ?'); params.push(f.decision) }
  if (f.tenantId !== undefined) { clauses.push('tenant_id = ?'); params.push(f.tenantId) }
  if (f.principal) { clauses.push('principal = ?'); params.push(f.principal) }
  if (f.role) { clauses.push('role = ?'); params.push(f.role) }
  if (f.permission) { clauses.push('permission = ?'); params.push(f.permission) }
  if (f.route) {
    // A plain substring test: no LIKE wildcard in the input is special. PostgreSQL has no instr().
    clauses.push(dbxDialect() === 'pg' ? 'strpos(route, ?) > 0' : 'instr(route, ?) > 0')
    params.push(f.route)
  }
  if (f.from !== undefined) { clauses.push('ts >= ?'); params.push(f.from) }
  if (f.to !== undefined) { clauses.push('ts < ?'); params.push(f.to) }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

export async function queryRbacShadowRows(
  f: ShadowLogFilter,
): Promise<{ entries: ShadowLogRow[]; total: number; limit: number; offset: number }> {
  const limit = Math.min(Math.max(f.limit ?? SHADOW_DEFAULT_LIMIT, 1), SHADOW_MAX_LIMIT)
  const offset = Math.max(f.offset ?? 0, 0)
  const { sql, params } = buildShadowWhere(f)
  const total = ((await dbx.get(`SELECT COUNT(*) AS n FROM rbac_shadow_log ${sql}`, ...params)) as { n: number }).n
  // Newest first; id breaks ties between rows written in the same second.
  const entries = await dbx.all<ShadowLogRow>(`SELECT * FROM rbac_shadow_log ${sql} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
  return { entries, total, limit, offset }
}

/** Aggregate view used by the daily monitor and the dashboard. */
export async function summarizeRbacShadowRows(f: Pick<ShadowLogFilter, 'from' | 'to' | 'tenantId'> = {}): Promise<ShadowSummary> {
  const { sql, params } = buildShadowWhere(f)

  const by_decision: Record<ShadowDecision, number> = { 'would-deny': 0, denied: 0, permitted: 0 }
  const rows = (await dbx.all(`SELECT decision, COUNT(*) AS n FROM rbac_shadow_log ${sql} GROUP BY decision`, ...params)) as Array<{ decision: ShadowDecision; n: number }>
  for (const r of rows) by_decision[r.decision] = r.n
  const total = by_decision['would-deny'] + by_decision.denied + by_decision.permitted

  // Denial shapes: would-deny and denied only (permitted rows are not a false-positive signal).
  const denialWhere = sql ? `${sql} AND decision IN ('would-deny','denied')` : `WHERE decision IN ('would-deny','denied')`
  const top_denials = (await dbx.all(`SELECT method, route, permission, role, decision, COUNT(*) AS count
         FROM rbac_shadow_log ${denialWhere}
        GROUP BY method, route, permission, role, decision
        ORDER BY count DESC, route ASC
        LIMIT ${SHADOW_TOP_N}`, ...params)) as ShadowSummary['top_denials']
  const denied_principals = (await dbx.all(`SELECT principal_kind, principal, role, COUNT(*) AS count
         FROM rbac_shadow_log ${denialWhere}
        GROUP BY principal_kind, principal, role
        ORDER BY count DESC, principal ASC
        LIMIT ${SHADOW_TOP_N}`, ...params)) as ShadowSummary['denied_principals']

  return { from: f.from ?? null, to: f.to ?? null, total, by_decision, top_denials, denied_principals }
}

/**
 * Admin-console audit row; `entity` is fixed to 'admin'. The actor is a dashboard user name for a signed-in person, anything
 * else (a token name, 'system') for every other caller.
 *
 * The row's tenant is the actor's, and it is looked up ONLY when the caller says the actor is a signed-in user
 * (`actorIsSessionUser`). A token name is chosen by whoever mints the token and can equal a user name of another tenant:
 * looking it up would file the row under that tenant and that person. Every other actor gets tenant NULL (read by a global
 * admin only), which is also the default, so a caller that forgets the flag cannot misfile a row.
 * The lookup and the insert run in one named system job (D2_JOBS.adminAuditWrite), whatever context the caller is in.
 */
export async function writeAdminAuditLog(actor: string, action: string, targetId: string | number, detail: Record<string, unknown>, opts: { actorIsSessionUser?: boolean } = {}): Promise<void> {
  await runAs.system(D2_JOBS.adminAuditWrite, async () => {
    const tenantId = opts.actorIsSessionUser ? await dashboardUserTenant(actor) : null
    await dbx.run('INSERT INTO agent_audit_log (agent_id, entity, action, entity_id, detail, tenant_id, trace_id, span_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', actor, 'admin', action, String(targetId), JSON.stringify(detail), tenantId, ...currentTraceColumns())
  })
}
