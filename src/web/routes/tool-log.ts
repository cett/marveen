import { logToolCall, analyzeWorkflowCandidates, getRecentToolCalls } from '../../db.js'
import { resolveWriteTenant } from '../../db/write-tenant.js'
import { readBody, json } from '../http-helpers.js'
import { MAX_ID_CHARS, runningTools } from '../fleet-live/running-tools.js'
import { actingAgentId, denyForeignAgent } from '../fleet-agent-identity.js'
import type { RouteContext } from './types.js'

const MAX_SUMMARY_CHARS = 1000
// The hook sends a summary of 200 characters: this is far above any call it makes.
const MAX_BODY_BYTES = 64 * 1024

export async function tryHandleToolLog(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  // POST /api/tool-log -- log a tool call (from PostToolUse hook). logToolCall
  // is the sole writer of the resulting `tool.call` OTel span (trace_id =
  // session_id, span_id = the CC-native tool_use_id) -- see src/db/audit.ts.
  if (path === '/api/tool-log' && method === 'POST') {
    const body = await readBody(req, { maxBytes: MAX_BODY_BYTES })
    const data = JSON.parse(body.toString()) as {
      session_id: string
      tool_name: string
      input_summary?: string
      success?: boolean
      agent_id?: string
      trace_id?: string
      duration_ms?: number
    }
    if (!data.session_id || !data.tool_name) { json(res, { error: 'required', hint: 'session_id and tool_name required' }, 400); return true }
    const success = data.success !== false
    if (data.agent_id && denyForeignAgent(ctx, data.agent_id)) return true
    const ended = actingAgentId(ctx, data.agent_id, '')
    if (ended && typeof data.trace_id === 'string') runningTools.end(ended, data.trace_id)
    await logToolCall(data.session_id, data.tool_name, data.input_summary ?? null, success, actingAgentId(ctx, data.agent_id, '') || null, data.trace_id ?? null, data.duration_ms ?? null)
    json(res, { ok: true })
    return true
  }

  // POST /api/tool-log/start -- a tool call began (from the PreToolUse hook). Kept in memory for the live view.
  if (path === '/api/tool-log/start' && method === 'POST') {
    // The caller is a hook with the agent's own token. A signed-in session, the shared dashboard token or a device key
    // names no agent, so it could put any text under any agent's running tool: refused whatever the RBAC mode says.
    if (ctx.auth?.kind !== 'token' || !ctx.tokenAgentId) {
      json(res, { error: 'forbidden', hint: 'An agent token is required' }, 403)
      return true
    }
    const body = await readBody(req, { maxBytes: MAX_BODY_BYTES })
    let data: Record<string, unknown>
    try { data = JSON.parse(body.toString()) as Record<string, unknown> } catch { data = {} }
    const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '')
    const claimed = text(data?.['agent_id'], MAX_BODY_BYTES)
    if (claimed && denyForeignAgent(ctx, claimed)) return true
    const agentId = actingAgentId(ctx, claimed, '')
    const toolUseId = text(data?.['tool_use_id'], MAX_BODY_BYTES)
    const name = text(data?.['tool_name'], MAX_ID_CHARS)
    if (!agentId || !toolUseId || !name) { json(res, { error: 'required', hint: 'agent_id, tool_use_id and tool_name required' }, 400); return true }
    const startedAt = Date.now()
    const tenantId = await resolveWriteTenant(agentId)
    // Not cut before the redaction when served: half a token would not match. The body limit bounds it.
    runningTools.start({ agentId, toolUseId, name, summary: text(data['input_summary'], MAX_SUMMARY_CHARS) || null, tenantId, startedAt })
    json(res, { ok: true })
    return true
  }

  // GET /api/tool-log -- recent tool calls
  if (path === '/api/tool-log' && method === 'GET') {
    const since = parseInt(url.searchParams.get('since') || '3600')
    json(res, await getRecentToolCalls(since))
    return true
  }

  // GET /api/tool-log/analyze -- workflow candidates
  if (path === '/api/tool-log/analyze' && method === 'GET') {
    const since = parseInt(url.searchParams.get('since') || '3600')
    const minCalls = parseInt(url.searchParams.get('min_calls') || '5')
    const gapSecs = parseInt(url.searchParams.get('gap') || '300')
    const candidates = await analyzeWorkflowCandidates(since, minCalls, gapSecs)
    // Return summarized form (without full tool_calls array to keep response small)
    const summary = candidates.map(c => ({
      session_id: c.session_id,
      tool_count: c.tool_calls.length,
      duration_minutes: c.duration_minutes,
      start_ts: c.start_ts,
      end_ts: c.end_ts,
      tools: [...new Set(c.tool_calls.map(t => t.tool_name))],
      steps_preview: c.tool_calls.slice(0, 10).map(t => ({
        tool: t.tool_name,
        description: t.input_summary || t.tool_name,
      })),
    }))
    json(res, summary)
    return true
  }

  return false
}
