// Reads of the fleet live view (src/web/fleet-live/). Both run under the caller's db context: on PostgreSQL the
// row-level-security policies narrow them like any other read of these tables.
import { dbx } from './facade.js'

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

export interface LastToolSpanRow {
  agent_id: string
  operation: string
  status: string
  start_ms: number
  end_ms: number | null
  attributes: string | null
}

/**
 * The newest tool span of each of these agents that started at or after `sinceMs`. `tenantId` null reads every
 * tenant the context may see; a string keeps that tenant's spans only (a span with no tenant is then left out).
 */
export async function getLastToolSpans(agentIds: string[], sinceMs: number, tenantId: string | null): Promise<LastToolSpanRow[]> {
  if (agentIds.length === 0) return []
  const placeholders = agentIds.map(() => '?').join(',')
  const tenantClause = tenantId === null ? '' : 'AND tenant_id = ?'
  const tenantParams = tenantId === null ? [] : [tenantId]
  return dbx.all<LastToolSpanRow>(`
    SELECT agent_id, operation, status, start_ms, end_ms, attributes
      FROM (
        SELECT agent_id, operation, status, start_ms, end_ms, attributes,
               ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY COALESCE(end_ms, start_ms) DESC) AS rn
          FROM otel_spans
         WHERE agent_id IN (${placeholders}) AND start_ms >= ? AND substr(operation, 1, 5) = 'tool.' ${tenantClause}
      ) AS ranked
     WHERE rn = 1
  `, ...agentIds, sinceMs, ...tenantParams)
}
