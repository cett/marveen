// Reads of the fleet live view (src/web/fleet-live/). They run under the caller's db context: on PostgreSQL the
// row-level-security policies narrow them like any other read of these tables. The view opens a named system context
// after its global-admin check (src/web/routes/fleet-live.ts) and narrows by tenant itself. A tenant user's view reads in
// its tenant context and opens one system read, getExclusiveAgentsOfTenant.
import { listEnabledAgentAvailability } from './agents.js'
import { spanInsertionColumn } from './audit.js'
import { FLEET_LIVE_EXCLUSIVE_JOB, runAs } from './context.js'
import { dbx } from './facade.js'
import { listTenants } from './observability.js'

/**
 * Of `agentIds`, those that serve `tenantId` and NO other tenant: by an enabled availability row or as the main agent of
 * an enabled tenant (the rule of getServedTenantIds). Read here over all rows, not per agent through that function: it
 * names only one tenant for an agent that is the main agent of two, and nothing in the schema forbids that.
 */
export async function getExclusiveAgentsOfTenant(agentIds: string[], tenantId: string): Promise<string[]> {
  if (agentIds.length === 0) return []
  return runAs.system(FLEET_LIVE_EXCLUSIVE_JOB, async () => {
    const served = new Map<string, Set<string>>(agentIds.map((id) => [id, new Set<string>()]))
    for (const row of await listEnabledAgentAvailability()) served.get(row.agent_id)?.add(row.tenant_id)
    for (const t of await listTenants()) if (t.main_agent_id !== null) served.get(t.main_agent_id)?.add(t.id)
    return agentIds.filter((id) => {
      const tenants = served.get(id)!
      return tenants.size === 1 && tenants.has(tenantId)
    })
  })
}

export interface MessageEdgeRow {
  from_agent: string
  to_agent: string
  tenant_id: string | null
  n: number
  last_at: number
}

/** Messages since `sinceSec` (epoch seconds), counted per sender, recipient and tenant. */
export async function getMessageEdgeRows(sinceSec: number): Promise<MessageEdgeRow[]> {
  return dbx.all<MessageEdgeRow>(`
    SELECT from_agent, to_agent, tenant_id, COUNT(*) AS n, MAX(created_at) AS last_at
      FROM agent_messages
     WHERE created_at >= ?
     GROUP BY from_agent, to_agent, tenant_id
  `, sinceSec)
}

/** The longest message text the stream carries, in characters. */
export const STREAM_TEXT_MAX_CHARS = 4000
// One poll reads at most this many new rows; the rest follows with the next polls.
const STREAM_ROW_LIMIT = 500

export interface StreamMessageRow {
  id: number
  from_agent: string
  to_agent: string
  tenant_id: string | null
  created_at: number
  text: string
  truncated: boolean | number
}

export async function getMessageHead(): Promise<number> {
  const row = await dbx.get<{ n: number | string | null }>('SELECT MAX(id) AS n FROM agent_messages')
  return Number(row?.n ?? 0)
}

// What the query reads, far past what is sent: a redaction has to see the whole text. A secret cut in two is not
// recognised, and redactions before it shorten the text and would pull the cut piece into the sent part. A text that
// reaches this length counts as cut, and a tenant user gets none of it (hub.ts).
export const STREAM_TEXT_READ_CHARS = 64_000

/** Messages inserted after `id`, oldest first. The text is cut in the query: a huge body never leaves the database. */
export async function getMessagesAfter(id: number): Promise<StreamMessageRow[]> {
  return dbx.all<StreamMessageRow>(`
    SELECT id, from_agent, to_agent, tenant_id, created_at,
           substr(content, 1, ${STREAM_TEXT_READ_CHARS}) AS text, length(content) > ${STREAM_TEXT_MAX_CHARS} AS truncated
      FROM agent_messages
     WHERE id > ?
     ORDER BY id
     LIMIT ${STREAM_ROW_LIMIT}
  `, id)
}


export async function getSpanHead(): Promise<number> {
  const row = await dbx.get<{ n: number | string | null }>(`SELECT MAX(${spanInsertionColumn()}) AS n FROM otel_spans`)
  return Number(row?.n ?? 0)
}

export interface StreamSpanRow extends LastToolSpanRow {
  seq: number | string
}

/** Tool spans inserted after `seq`, in insertion order. */
export async function getToolSpansAfter(seq: number): Promise<StreamSpanRow[]> {
  const column = spanInsertionColumn()
  return dbx.all<StreamSpanRow>(`
    SELECT ${column} AS seq, agent_id, tenant_id, operation, status, start_ms, end_ms, attributes
      FROM otel_spans
     WHERE ${column} > ? AND substr(operation, 1, 5) = 'tool.'
     ORDER BY ${column}
     LIMIT ${STREAM_ROW_LIMIT}
  `, seq)
}

export interface LastToolSpanRow {
  agent_id: string
  tenant_id: string | null
  operation: string
  status: string
  start_ms: number
  end_ms: number | null
  attributes: string | null
}

/**
 * The newest tool span of each of these agents IN EACH TENANT that started at or after `sinceMs`: a tenant-filtered
 * view needs the newest of its own tenant, not the newest of all with the others dropped.
 */
export async function getLastToolSpans(agentIds: string[], sinceMs: number): Promise<LastToolSpanRow[]> {
  if (agentIds.length === 0) return []
  const placeholders = agentIds.map(() => '?').join(',')
  return dbx.all<LastToolSpanRow>(`
    SELECT agent_id, tenant_id, operation, status, start_ms, end_ms, attributes
      FROM (
        SELECT agent_id, tenant_id, operation, status, start_ms, end_ms, attributes,
               ROW_NUMBER() OVER (PARTITION BY agent_id, tenant_id ORDER BY COALESCE(end_ms, start_ms) DESC) AS rn
          FROM otel_spans
         WHERE agent_id IN (${placeholders}) AND start_ms >= ? AND substr(operation, 1, 5) = 'tool.'
      ) AS ranked
     WHERE rn = 1
  `, ...agentIds, sinceMs)
}
