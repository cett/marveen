// OTel F2 (#800/#803): POST /api/tool-log also writes a closed tool.call
// span to otel_spans, so PostToolUse hook data becomes exportable via the
// OTel F1 push exporter without a second hook round-trip. Real database
// (useTestDb, not a db.js mock) so the route's actual upsertOtelSpan call is exercised.

import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { tryHandleToolLog } from '../web/routes/tool-log.js'
import type { RouteContext } from '../web/routes/types.js'
import { useTestDb } from './helpers/with-test-db.js'

// Every test starts on a fresh database (useTestDb): the spans of one test never reach the next one.
const { dbx } = useTestDb()

function makeCtx(method: string, path: string, body?: object): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as any
  req.method = method
  req.headers = {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b || '{}') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url } as RouteContext, out }
}

async function getSpan(traceId: string, spanId: string) {
  return (await dbx.get('SELECT * FROM otel_spans WHERE trace_id = ? AND span_id = ?', traceId, spanId)) as any
}

describe('POST /api/tool-log -- OTel span side effect', () => {
  it('writes a closed span keyed by session_id (trace) + tool_use_id (span)', async () => {
    const { ctx, out } = makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-1',
      tool_name: 'Bash',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-1',
      duration_ms: 250,
    })
    const handled = await tryHandleToolLog(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)

    const span = await getSpan('session-otel-1', 'tooluse-otel-1')
    expect(span).toBeDefined()
    expect(span.agent_id).toBe('agent-a')
    expect(span.operation).toBe('tool.Bash')
    expect(span.status).toBe('ok')
    expect(span.end_ms).not.toBeNull()
  })

  it('sets status=error when success is false', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-2',
      tool_name: 'Bash',
      success: false,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-2',
    }).ctx)

    const span = await getSpan('session-otel-2', 'tooluse-otel-2')
    expect(span.status).toBe('error')
  })

  it('derives start_ms from end_ms - duration_ms', async () => {
    const before = Date.now()
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-3',
      tool_name: 'Bash',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-3',
      duration_ms: 5000,
    }).ctx)
    const after = Date.now()

    const span = await getSpan('session-otel-3', 'tooluse-otel-3')
    expect(span.end_ms - span.start_ms).toBe(5000)
    expect(span.end_ms).toBeGreaterThanOrEqual(before)
    expect(span.end_ms).toBeLessThanOrEqual(after)
  })

  it('records mcp_server attribute for an mcp__<server>__<tool> call', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-4',
      tool_name: 'mcp__github__get_pull_request',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-4',
    }).ctx)

    const span = await getSpan('session-otel-4', 'tooluse-otel-4')
    const attrs = JSON.parse(span.attributes)
    expect(attrs.tool_name).toBe('mcp__github__get_pull_request')
    expect(attrs.mcp_server).toBe('github')
    expect(attrs.mcp_tool).toBe('get_pull_request')
  })

  it('splits on the first __ so an underscored server name keeps its full name', async () => {
    // #800 F4: e.g. mcp__plugin_telegram_telegram__reply -- the server
    // segment itself contains underscores; only the tool segment after the
    // first "__" boundary should end up as mcp_tool.
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-4b',
      tool_name: 'mcp__plugin_telegram_telegram__reply',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-4b',
    }).ctx)

    const span = await getSpan('session-otel-4b', 'tooluse-otel-4b')
    const attrs = JSON.parse(span.attributes)
    expect(attrs.mcp_server).toBe('plugin_telegram_telegram')
    expect(attrs.mcp_tool).toBe('reply')
  })

  it('records input_summary in attributes when provided', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-4c',
      tool_name: 'Bash',
      input_summary: 'ls -la /tmp',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-4c',
    }).ctx)

    const span = await getSpan('session-otel-4c', 'tooluse-otel-4c')
    const attrs = JSON.parse(span.attributes)
    expect(attrs.input_summary).toBe('ls -la /tmp')
  })

  it('omits input_summary from attributes when not provided', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-4d',
      tool_name: 'Bash',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-4d',
    }).ctx)

    const span = await getSpan('session-otel-4d', 'tooluse-otel-4d')
    const attrs = JSON.parse(span.attributes)
    expect(attrs.input_summary).toBeUndefined()
  })

  it('omits mcp_server and mcp_tool attributes for a non-MCP tool', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-5',
      tool_name: 'Read',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-otel-5',
    }).ctx)

    const span = await getSpan('session-otel-5', 'tooluse-otel-5')
    const attrs = JSON.parse(span.attributes)
    expect(attrs.mcp_server).toBeUndefined()
    expect(attrs.mcp_tool).toBeUndefined()
  })

  it('does not write a span when trace_id (tool_use_id) is missing', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-6',
      tool_name: 'Bash',
      success: true,
      agent_id: 'agent-a',
    }).ctx)

    const rows = await dbx.all('SELECT * FROM otel_spans WHERE trace_id = ?', 'session-otel-6')
    expect(rows).toHaveLength(0)
  })

  it('does not write a span when agent_id is missing, but still returns 200 (tool_call_log retired)', async () => {
    const { ctx, out } = makeCtx('POST', '/api/tool-log', {
      session_id: 'session-otel-7',
      tool_name: 'Bash',
      success: true,
      trace_id: 'tooluse-otel-7',
    })
    await tryHandleToolLog(ctx)
    expect(out.status).toBe(200)

    const rows = await dbx.all('SELECT * FROM otel_spans WHERE trace_id = ?', 'session-otel-7')
    expect(rows).toHaveLength(0)
  })

  it('still returns 400 and writes nothing when session_id/tool_name are missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/tool-log', { session_id: 'session-otel-8' })
    await tryHandleToolLog(ctx)
    expect(out.status).toBe(400)
    const rows = await dbx.all('SELECT * FROM otel_spans WHERE trace_id = ?', 'session-otel-8')
    expect(rows).toHaveLength(0)
  })

  it('falls through (returns false) for an unrelated path', async () => {
    const { ctx } = makeCtx('GET', '/api/something-else')
    expect(await tryHandleToolLog(ctx)).toBe(false)
  })
})

describe('GET /api/tool-log -- recent tool calls (reads back from otel_spans)', () => {
  it('returns calls logged within the "since" window, oldest first', async () => {
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-recent-1',
      tool_name: 'Read',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-recent-1a',
    }).ctx)
    await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
      session_id: 'session-recent-1',
      tool_name: 'Bash',
      success: true,
      agent_id: 'agent-a',
      trace_id: 'tooluse-recent-1b',
    }).ctx)

    const { ctx, out } = makeCtx('GET', '/api/tool-log?since=3600')
    const handled = await tryHandleToolLog(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(Array.isArray(out.body)).toBe(true)
    const rows = out.body.filter((r: any) => r.session_id === 'session-recent-1')
    expect(rows).toHaveLength(2)
    expect(rows[0].tool_name).toBe('Read')
    expect(rows[1].tool_name).toBe('Bash')
  })

  it('defaults "since" to 3600 seconds when the query param is absent', async () => {
    const { ctx, out } = makeCtx('GET', '/api/tool-log')
    await tryHandleToolLog(ctx)
    expect(out.status).toBe(200)
    expect(Array.isArray(out.body)).toBe(true)
  })
})

describe('GET /api/tool-log/analyze -- workflow candidate summaries', () => {
  it('groups same-session calls into one candidate with a de-duplicated tools list and a steps preview', async () => {
    const sessionId = 'session-analyze-1'
    for (const [tool, traceSuffix] of [['Read', 'a'], ['Read', 'b'], ['Bash', 'c'], ['Bash', 'd'], ['Write', 'e']] as const) {
      await tryHandleToolLog(makeCtx('POST', '/api/tool-log', {
        session_id: sessionId,
        tool_name: tool,
        input_summary: `${tool} call ${traceSuffix}`,
        success: true,
        agent_id: 'agent-a',
        trace_id: `tooluse-analyze-1${traceSuffix}`,
      }).ctx)
    }

    const { ctx, out } = makeCtx('GET', '/api/tool-log/analyze?since=3600&min_calls=1&gap=300')
    const handled = await tryHandleToolLog(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(Array.isArray(out.body)).toBe(true)

    const candidate = out.body.find((c: any) => c.session_id === sessionId)
    expect(candidate).toBeDefined()
    expect(candidate.tool_count).toBe(5)
    expect(candidate.tools.sort()).toEqual(['Bash', 'Read', 'Write'])
    expect(candidate.steps_preview).toHaveLength(5)
    expect(candidate.steps_preview[0]).toEqual({ tool: 'Read', description: 'Read call a' })
    // Summary form omits the raw tool_calls array to keep the response small.
    expect(candidate.tool_calls).toBeUndefined()
  })

  it('applies default since/min_calls/gap when the query params are absent', async () => {
    const { ctx, out } = makeCtx('GET', '/api/tool-log/analyze')
    const handled = await tryHandleToolLog(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(Array.isArray(out.body)).toBe(true)
  })

  it('returns an empty array when no chunk meets the min_calls threshold', async () => {
    const { ctx, out } = makeCtx('GET', '/api/tool-log/analyze?min_calls=999')
    await tryHandleToolLog(ctx)
    expect(out.body).toEqual([])
  })
})
