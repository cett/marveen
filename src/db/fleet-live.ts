// Reads of the fleet live view (src/web/fleet-live/). They run under the caller's db context: on PostgreSQL the
// row-level-security policies narrow them like any other read of these tables. The view opens a named system context
// after its global-admin check (src/web/routes/fleet-live.ts) and narrows by tenant itself.
import { dbx, dbxDialect } from './facade.js'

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

/** Messages inserted after `id`, oldest first. The text is cut in the query: a huge body never leaves the database. */
export async function getMessagesAfter(id: number): Promise<StreamMessageRow[]> {
  return dbx.all<StreamMessageRow>(`
    SELECT id, from_agent, to_agent, tenant_id, created_at,
           substr(content, 1, ${STREAM_TEXT_MAX_CHARS}) AS text, length(content) > ${STREAM_TEXT_MAX_CHARS} AS truncated
      FROM agent_messages
     WHERE id > ?
     ORDER BY id
     LIMIT ${STREAM_ROW_LIMIT}
  `, id)
}

// The insertion number of a span: otel_spans has no id column of its own on SQLite (rowid), and PostgreSQL has no rowid.
const spanSeq = (): string => (dbxDialect() === 'pg' ? 'seq' : 'rowid')

export async function getSpanHead(): Promise<number> {
  const row = await dbx.get<{ n: number | string | null }>(`SELECT MAX(${spanSeq()}) AS n FROM otel_spans`)
  return Number(row?.n ?? 0)
}

export interface StreamSpanRow extends LastToolSpanRow {
  seq: number | string
}

/** Tool spans inserted after `seq`, in insertion order. */
export async function getToolSpansAfter(seq: number): Promise<StreamSpanRow[]> {
  const column = spanSeq()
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
