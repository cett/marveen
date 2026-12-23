// The running tool of the fleet live view: the register, the two routes that feed it and the PreToolUse half of the
// logging hook. What a viewer gets of it is in the hub and snapshot suites.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import http from 'node:http'
import { Readable } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import {
  IDLE_GRACE_MS, MAX_AGENTS, MAX_ID_CHARS, MAX_REMEMBERED_ENDS, MAX_RUNNING_PER_AGENT, RUNNING_TTL_MS, RunningTools, runningTools,
  type RunningCall,
} from '../web/fleet-live/running-tools.js'
import { resolveRequiredPermission } from '../web/rbac.js'
import { tryHandleToolLog } from '../web/routes/tool-log.js'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../db/write-tenant.js', () => ({ resolveWriteTenant: (agent: string) => Promise.resolve(`tenant-of-${agent}`) }))
vi.mock('../db.js', () => ({
  logToolCall: () => Promise.resolve(), analyzeWorkflowCandidates: () => Promise.resolve([]), getRecentToolCalls: () => Promise.resolve([]),
}))

const call = (over: Partial<RunningCall> = {}): RunningCall =>
  ({ agentId: 'agent-a', toolUseId: 'call-1', name: 'Bash', summary: null, tenantId: 'tenant-a', startedAt: 1000, ...over })
const ids = (r: RunningTools, idle: string[] = [], now = 1000): string[] => r.view(idle, now).calls.map((c) => c.toolUseId)

describe('the register', () => {
  it('holds a call from its start to its end; another agent cannot end it', () => {
    const r = new RunningTools()
    r.start(call())
    r.end('agent-b', 'call-1')
    expect(ids(r)).toEqual(['call-1'])
    r.end('AGENT-A', 'call-1')
    expect(ids(r)).toEqual([])
  })

  it('an end that came first wins, and the agent still counts as known', () => {
    const r = new RunningTools()
    r.end('agent-a', 'call-1')
    r.start(call())
    expect(ids(r)).toEqual([])
    expect([...r.view([], 1000).known]).toEqual(['agent-a'])
  })

  it('drops the call of an idle agent after the grace, and any call after the TTL', () => {
    const r = new RunningTools()
    r.start(call())
    r.start(call({ agentId: 'agent-b', toolUseId: 'call-2' }))
    expect(ids(r, ['Agent-A'], 1000 + IDLE_GRACE_MS - 1)).toEqual(['call-1', 'call-2'])
    expect(ids(r, ['Agent-A'], 1000 + IDLE_GRACE_MS)).toEqual(['call-2'])
    expect(ids(r, [], 1000 + RUNNING_TTL_MS - 1)).toEqual(['call-2'])
    expect(ids(r, [], 1000 + RUNNING_TTL_MS)).toEqual([])
  })

  it('takes no oversized id, at the start or at the end', () => {
    const r = new RunningTools()
    const long = 'x'.repeat(MAX_ID_CHARS)
    r.start(call({ toolUseId: `${long}y` }))
    r.start(call({ agentId: `${long}y`, toolUseId: 'call-2' }))
    expect(ids(r)).toEqual([])
    r.end('agent-a', 'oldest')
    for (let i = 0; i < MAX_REMEMBERED_ENDS; i++) r.end('agent-a', `${long}${i}`)
    r.start(call({ toolUseId: 'oldest' }))
    expect(ids(r)).toEqual([])
    r.start(call({ toolUseId: long }))
    expect(ids(r)).toEqual([long])
  })

  it('is bounded: calls per agent, remembered ends and agents', () => {
    const r = new RunningTools()
    for (let i = 0; i <= MAX_RUNNING_PER_AGENT; i++) r.start(call({ toolUseId: `c${i}` }))
    expect(ids(r)).toHaveLength(MAX_RUNNING_PER_AGENT)
    expect(ids(r)).not.toContain('c0')
    r.reset()
    r.end('agent-a', 'oldest')
    for (let i = 0; i < MAX_REMEMBERED_ENDS; i++) r.end('agent-a', `e${i}`)
    r.start(call({ toolUseId: 'oldest' }))
    expect(ids(r)).toEqual(['oldest'])
    r.reset()
    for (let i = 0; i <= MAX_AGENTS; i++) r.start(call({ agentId: `agent-${i}` }))
    expect(r.view([], 1000).known.size).toBe(MAX_AGENTS)
  })
})

/** A caller as web.ts puts it on the context. Default: an agent token of `tokenAgentId`, else the shared admin token. */
async function post(path: string, body: unknown, tokenAgentId?: string, caller: Partial<RouteContext> = {}): Promise<number> {
  let status = 200
  const res = { writeHead: (s: number) => { status = s }, setHeader: () => {}, end: () => {} }
  const req = Object.assign(Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), { headers: {} })
  const url = new URL(`http://localhost${path}`)
  const ctx = {
    req, res, path, method: 'POST', url, tokenAgentId, role: tokenAgentId ? 'fleet_agent' : 'admin', auth: { kind: 'token' }, ...caller,
  } as unknown as RouteContext
  expect(await tryHandleToolLog(ctx)).toBe(true)
  return status
}
const running = () => runningTools.view([], Date.now()).calls
const start = { agent_id: 'agent-a', tool_use_id: 'call-1', tool_name: 'Bash', input_summary: 'ls' }
const log = { session_id: 's', tool_name: 'Bash', agent_id: 'agent-a', trace_id: 'call-1' }

describe('POST /api/tool-log/start', () => {
  beforeEach(() => runningTools.reset())

  it('registers the call with the tenant of the agent; the log of the same call ends it', async () => {
    expect(await post('/api/tool-log/start', start, 'agent-a')).toBe(200)
    expect(running()).toMatchObject([{ agentId: 'agent-a', toolUseId: 'call-1', name: 'Bash', summary: 'ls', tenantId: 'tenant-of-agent-a' }])
    expect(await post('/api/tool-log', log, 'agent-a')).toBe(200)
    expect(running()).toEqual([])
  })

  it('an agent announces and ends its own calls only', async () => {
    expect(await post('/api/tool-log/start', start, 'agent-b')).toBe(403)
    expect(running()).toEqual([])
    await post('/api/tool-log/start', start, 'agent-a')
    expect(await post('/api/tool-log', log, 'agent-b')).toBe(403)
    expect(running()).toHaveLength(1)
  })

  // An agent-bound admin token (the main agent's) falls back to no agent when the body names none.
  it.each([
    ['no id', { ...start, tool_use_id: '' }], ['no name', { ...start, tool_name: 1 }], ['no agent', { ...start, agent_id: undefined }],
    ['not JSON', 'nope'], ['null', 'null'],
  ])('400 and nothing registered: %s', async (_label, body) => {
    expect(await post('/api/tool-log/start', body, 'agent-a', { role: 'admin' })).toBe(400)
    expect(running()).toEqual([])
  })

  it.each([
    ['a signed-in admin', undefined, { auth: { kind: 'session', user: 'user-a' }, role: 'admin' }],
    ['a signed-in tenant admin', undefined, { auth: { kind: 'session', user: 'user-a' }, role: 'tenant_admin' }],
    ['a session with no role', undefined, { auth: { kind: 'session', user: 'user-a' }, role: undefined }],
    ['the shared dashboard token', undefined, {}],
    ['a device key', undefined, { auth: { kind: 'device', device: 'device-a' }, role: undefined }],
    ['a federation peer', undefined, { auth: { kind: 'federation', peer: 'peer-a' }, role: undefined }],
    // defence in depth: web.ts puts tokenAgentId on token callers only
    ['a session that carries an agent id', 'agent-a', { auth: { kind: 'session', user: 'user-a' }, role: 'admin' }],
  ])('403 and nothing registered: %s', async (_label, tokenAgentId, caller) => {
    expect(await post('/api/tool-log/start', start, tokenAgentId, caller as Partial<RouteContext>)).toBe(403)
    expect(running()).toEqual([])
  })

  it('takes the agent-bound admin token of the main agent', async () => {
    expect(await post('/api/tool-log/start', start, 'agent-a', { role: 'admin' })).toBe(200)
    expect(running()).toHaveLength(1)
  })

  it('a failed call ends like a finished one', async () => {
    await post('/api/tool-log/start', start, 'agent-a')
    expect(await post('/api/tool-log', { ...log, success: false }, 'agent-a')).toBe(200)
    expect(running()).toEqual([])
  })

  it.each(['/api/tool-log/start', '/api/tool-log'])('%s refuses a body over 64 KiB', async (path) => {
    await expect(post(path, { ...start, ...log, input_summary: 'x'.repeat(70_000) }, 'agent-a')).rejects.toThrow()
    expect(running()).toEqual([])
  })

  it('asks for the same permission as the log', () => {
    expect(resolveRequiredPermission('POST', '/api/tool-log/start')).toBe('telemetry:write')
    expect(resolveRequiredPermission('POST', '/api/v1/tool-log/start')).toBe(resolveRequiredPermission('POST', '/api/v1/tool-log'))
  })
})

describe('tool-log-capture.py', () => {
  const hook = fileURLToPath(new URL('../../scripts/hooks/tool-log-capture.py', import.meta.url))
  let server: http.Server
  let seen: Array<{ url: string; body: any }>

  beforeEach(async () => {
    seen = []
    server = http.createServer((req, res) => {
      let data = ''
      req.on('data', (c) => { data += c })
      req.on('end', () => { seen.push({ url: req.url!, body: JSON.parse(data) }); res.end('{}') })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  })
  afterEach(async () => { await new Promise((done) => server.close(done)) })

  // The token lookup is replaced: the test reads no credential of the machine.
  function run(payload: unknown, port = (server.address() as AddressInfo).port): Promise<{ code: number; stdout: string }> {
    const shim = [
      'import os, runpy, sys, types',
      'sys.path.insert(0, os.path.dirname(sys.argv[1]))',
      'import agent_token',
      "agent_token.resolve = lambda **kw: types.SimpleNamespace(token='t', headers=lambda h: h)",
      "runpy.run_path(sys.argv[1], run_name='__main__')",
    ].join('\n')
    return new Promise((resolve) => {
      const child = execFile('python3', ['-c', shim, hook], { env: { ...process.env, WEB_PORT: String(port) } },
        (err, stdout) => resolve({ code: err ? Number(err.code) : 0, stdout }))
      child.stdin!.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
    })
  }
  const payload = {
    hook_event_name: 'PreToolUse', session_id: 's', tool_name: 'Bash', tool_use_id: 'call-1', cwd: '/x',
    tool_input: { command: 'echo token=abcdefgh123' },
  }

  it('PreToolUse announces the start, redacted, and writes no tool call', async () => {
    expect(await run(payload)).toEqual({ code: 0, stdout: '' })
    expect(seen.map((s) => s.url)).toEqual(['/api/tool-log/start'])
    expect(seen[0]!.body).toMatchObject({ tool_use_id: 'call-1', tool_name: 'Bash', input_summary: 'echo token=[REDACTED]' })
  })

  it.each([
    // the failure event has no tool_response: its name alone says the call failed
    ['PostToolUseFailure', { error: 'boom' }, false],
    ['PostToolUse', { tool_response: { is_error: false } }, true],
    ['PostToolUse', { tool_response: { is_error: true } }, false],
  ])('%s logs the call and names it with its tool_use_id (%j)', async (event, extra, success) => {
    expect(await run({ ...payload, ...extra, hook_event_name: event })).toEqual({ code: 0, stdout: '' })
    expect(seen.map((s) => s.url)).toEqual(['/api/tool-log'])
    expect(seen[0]!.body).toMatchObject({ trace_id: 'call-1', success })
  })

  it('never blocks: exit 0 and silent on a dead dashboard and on a broken payload', async () => {
    expect(await run(payload, 1)).toEqual({ code: 0, stdout: '' })
    expect(await run({ ...payload, tool_input: 'not an object' })).toEqual({ code: 0, stdout: '' })
    expect(await run('not json')).toEqual({ code: 0, stdout: '' })
    expect(seen).toEqual([])
  })
})
