// Route-level tests for /api/hook-audit -- POST (hook scripts write a
// verdict), GET (dashboard query), POST /prune. No mocking needed: the
// handler's only dependencies are db.ts (a real throwaway database) and the
// generic http-helpers, so this exercises the real storage layer end to end.

import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import { listHookAuditLog } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { tryHandleHookAudit } from '../web/routes/hook-audit.js'
import type { RouteContext } from '../web/routes/types.js'

const { dbx } = useTestDb()

function makeCtx(
  method: string,
  path: string,
  body?: object,
  query?: Record<string, string>,
): { ctx: RouteContext; out: { status: number; body: unknown } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = Readable.from(buf.length ? [buf] : []) as Readable & { method?: string; headers?: Record<string, string> }
  req.method = method
  req.headers = {}
  const out = { status: 200, body: null as unknown }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader(_k: string, _v: string) {},
    end(b?: string | Buffer) {
      if (!b) return
      const str = Buffer.isBuffer(b) ? b.toString('utf-8') : b
      try { out.body = JSON.parse(str) } catch { out.body = str }
    },
  }
  const qs = query ? '?' + new URLSearchParams(query).toString() : ''
  const url = new URL(`http://localhost:3420${path}${qs}`)
  return {
    ctx: { req, res, path: url.pathname, method, url, role: 'admin', tenantId: null } as unknown as RouteContext,
    out,
  }
}

describe('POST /api/hook-audit', () => {
  it('records a deny verdict and returns ok', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', {
      agent_id: 'agent-a',
      hook_type: 'PostToolUse',
      verdict: 'deny',
      tool_name: 'mcp__example__fetch',
      content_hash: 'abc123',
      reason: 'injection_pattern_ignore_instructions',
      session_id: 'sess-1',
    })
    const handled = await tryHandleHookAudit(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true })

    const rows = await listHookAuditLog()
    expect(rows).toHaveLength(1)
    expect(rows[0].reason).toBe('injection_pattern_ignore_instructions')
  })

  it('rejects a missing hook_type with 400', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', { verdict: 'deny' })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
    expect((out.body as { error: string }).error).toBe('invalid_value')
  })

  it('rejects an invalid hook_type with 400', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', { hook_type: 'NotAHook', verdict: 'deny' })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
  })

  it('rejects a missing verdict with 400', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', { hook_type: 'PostToolUse' })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
  })

  it('rejects an invalid verdict with 400', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', { hook_type: 'PostToolUse', verdict: 'maybe' })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
  })

  it('records the trigger_source when provided', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'handoff', agent_id: 'agent-a', trigger_source: 'watchdog',
    })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(200)
    const rows = await listHookAuditLog()
    expect(rows[0].trigger_source).toBe('watchdog')
  })

  it('leaves trigger_source null when not provided', async () => {
    const { ctx } = makeCtx('POST', '/api/hook-audit', { hook_type: 'PostToolUse', verdict: 'deny' })
    await tryHandleHookAudit(ctx)
    const rows = await listHookAuditLog()
    expect(rows[0].trigger_source).toBeNull()
  })

  it('rejects an invalid trigger_source with 400', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'handoff', trigger_source: 'something-else',
    })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
  })
})

describe('GET /api/hook-audit', () => {
  async function seed() {
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'deny', agent_id: 'agent-a', reason: 'r1',
    }).ctx)
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'deny', agent_id: 'agent-b', reason: 'r2',
    }).ctx)
  }

  it('returns all entries within the window', async () => {
    await seed()
    const { ctx, out } = makeCtx('GET', '/api/hook-audit')
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(200)
    expect((out.body as { total: number }).total).toBe(2)
  })

  it('filters by verdict', async () => {
    await seed()
    // a row the filter has to leave out
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', { hook_type: 'PostToolUse', verdict: 'allow', agent_id: 'agent-a' }).ctx)
    const { ctx, out } = makeCtx('GET', '/api/hook-audit', undefined, { verdict: 'deny' })
    await tryHandleHookAudit(ctx)
    expect((out.body as { total: number }).total).toBe(2)
  })

  it('rejects an invalid verdict filter with 400', async () => {
    const { ctx, out } = makeCtx('GET', '/api/hook-audit', undefined, { verdict: 'bogus' })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
  })

  it('filters by agent', async () => {
    await seed()
    const { ctx, out } = makeCtx('GET', '/api/hook-audit', undefined, { agent: 'agent-a' })
    await tryHandleHookAudit(ctx)
    const entries = (out.body as { entries: Array<{ agent_id: string }> }).entries
    expect(entries).toHaveLength(1)
    expect(entries[0].agent_id).toBe('agent-a')
  })

  it('filters by trigger_source', async () => {
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'handoff', agent_id: 'agent-a', trigger_source: 'watchdog',
    }).ctx)
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PreCompact', verdict: 'allow', agent_id: 'agent-a', trigger_source: 'compact-monitor',
    }).ctx)

    const { ctx, out } = makeCtx('GET', '/api/hook-audit', undefined, { trigger_source: 'compact-monitor' })
    await tryHandleHookAudit(ctx)
    const entries = (out.body as { entries: Array<{ trigger_source: string }> }).entries
    expect(entries).toHaveLength(1)
    expect(entries[0].trigger_source).toBe('compact-monitor')
  })

  it('rejects an invalid trigger_source filter with 400', async () => {
    const { ctx, out } = makeCtx('GET', '/api/hook-audit', undefined, { trigger_source: 'bogus' })
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(400)
  })
})

describe('POST /api/hook-audit/prune', () => {
  it('accepts an empty body and returns ok', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit/prune', {})
    const handled = await tryHandleHookAudit(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true, deleted: 0 })
  })

  it('prunes entries older than older_than_secs', async () => {
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'deny', reason: 'will-be-pruned',
    }).ctx)
    // The window is at least one day, so the row is aged by hand: two days old, one day window.
    await dbx.run('UPDATE hook_audit_log SET ts = ts - 172800')

    const { ctx, out } = makeCtx('POST', '/api/hook-audit/prune', { older_than_secs: 86400 })
    await tryHandleHookAudit(ctx)
    expect(out.body).toEqual({ ok: true, deleted: 1 })

    const rows = await listHookAuditLog()
    expect(rows).toHaveLength(0)
  })

  it('keeps an entry newer than the window', async () => {
    await tryHandleHookAudit(makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse', verdict: 'deny', reason: 'stays',
    }).ctx)
    const { ctx, out } = makeCtx('POST', '/api/hook-audit/prune', { older_than_secs: 86400 })
    await tryHandleHookAudit(ctx)
    expect(out.body).toEqual({ ok: true, deleted: 0 })
    expect(await listHookAuditLog()).toHaveLength(1)
  })
})

describe('POST /api/hook-audit accepts the handoff verdict', () => {
  it('records a handoff verdict (context watchdog phase 3)', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', {
      hook_type: 'PostToolUse',
      verdict: 'handoff',
      agent_id: 'agent-a',
      tool_name: 'Bash',
      reason: 'ctx=62%;interlock=yes',
    })
    const handled = await tryHandleHookAudit(ctx)
    expect(handled).toBe(true)
    expect(out.status).toBe(200)
    const rows = await listHookAuditLog({ verdict: 'handoff' })
    expect(rows).toHaveLength(1)
  })
})

describe('unrelated paths', () => {
  it('returns false and does not handle', async () => {
    const { ctx } = makeCtx('GET', '/api/something-else')
    const handled = await tryHandleHookAudit(ctx)
    expect(handled).toBe(false)
  })
})

describe('POST /api/hook-audit: agent_id of an agent-bound admin token', () => {
  function boundAdminCtx(body: object, tokenAgentId: string | undefined) {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', body)
    const bound = ctx as unknown as RouteContext
    bound.role = 'admin'
    bound.auth = { kind: 'token', tokenName: 'main-agent' }
    bound.tokenAgentId = tokenAgentId
    return { ctx: bound, out }
  }

  it('stamps the token agent when the body names none (watchdog handoff row)', async () => {
    const { ctx, out } = boundAdminCtx(
      { hook_type: 'PostToolUse', verdict: 'handoff', trigger_source: 'watchdog' },
      'agent-main',
    )
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(200)
    const rows = await listHookAuditLog()
    expect(rows).toHaveLength(1)
    expect(rows[0].agent_id).toBe('agent-main')
  })

  it('keeps an explicit agent_id from the body', async () => {
    const { ctx, out } = boundAdminCtx(
      { hook_type: 'PostToolUse', verdict: 'deny', agent_id: 'agent-b' },
      'agent-main',
    )
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(200)
    const rows = await listHookAuditLog()
    expect(rows[0].agent_id).toBe('agent-b')
  })

  it('leaves agent_id null for an admin with no bound agent (operator token)', async () => {
    const { ctx, out } = boundAdminCtx({ hook_type: 'PostToolUse', verdict: 'deny' }, undefined)
    await tryHandleHookAudit(ctx)
    expect(out.status).toBe(200)
    const rows = await listHookAuditLog()
    expect(rows[0].agent_id).toBeNull()
  })

  it('a fleet_agent token without agent_id still acts as itself (unchanged)', async () => {
    const { ctx, out } = makeCtx('POST', '/api/hook-audit', { hook_type: 'PostToolUse', verdict: 'handoff' })
    const fleet = ctx as unknown as RouteContext
    fleet.role = 'fleet_agent'
    fleet.auth = { kind: 'token', tokenName: 'agent-a' }
    fleet.tokenAgentId = 'agent-a'
    await tryHandleHookAudit(fleet)
    expect(out.status).toBe(200)
    const rows = await listHookAuditLog()
    expect(rows[0].agent_id).toBe('agent-a')
  })
})
