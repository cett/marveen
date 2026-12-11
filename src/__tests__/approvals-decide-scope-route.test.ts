// PATCH /api/approvals/:id when the db function refuses the context (E2-a): an agent, viewer or public db context may not decide at
// all, and the route answers 403 with a hint (a refusal, not a 500), the row stays pending. The route checks come BEFORE the db
// function, so this state is not reachable through the real gate chain (a fleet_agent token is refused earlier); the cells open the
// db context around the handler on purpose, as a second layer under the route's own checks.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import { initDatabase, createApproval, getApproval } from '../db.js'
import { runAs } from '../db/context.js'
import { tryHandleApprovals } from '../web/routes/approvals.js'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../web/agent-config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../web/agent-config.js')>()),
  listAgentNames: () => ['agent-a'],
  isKnownAgent: (n: string) => ['agent-a', 'main-agent'].includes(n),
}))
vi.mock('../config.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../config.js')>()), MAIN_AGENT_ID: 'main-agent' }))

/** The PATCH, handled by the real route, with the db context the caller opens around it. */
async function patch(open: <T>(fn: () => T) => T, id: string, status = 'approved') {
  const url = new URL(`http://localhost:3420/api/approvals/${id}`)
  const buf = Buffer.from(JSON.stringify({ status }))
  const req = new EventEmitter() as unknown as http.IncomingMessage
  req.method = 'PATCH'
  req.headers = {}
  ;(req as unknown as { destroy: () => void }).destroy = () => {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out: { status: number; body: Record<string, unknown> } = { status: 200, body: {} }
  const res = {
    writeHead(s: number) { out.status = s },
    setHeader() {},
    end(b?: string | Buffer) {
      if (!b) return
      try { out.body = JSON.parse(Buffer.isBuffer(b) ? b.toString('utf-8') : b) } catch { /* not JSON */ }
    },
  } as unknown as http.ServerResponse
  const ctx = { req, res, path: url.pathname, method: 'PATCH', url, role: 'admin', auth: { kind: 'token', tokenName: 'operator-a' } } as unknown as RouteContext
  expect(await open(() => tryHandleApprovals(ctx))).toBe(true)
  return out
}

beforeEach(async () => {
  initDatabase(':memory:')
  await createApproval({ id: 'appr-1', agent_id: 'agent-a', category: 'deploy', action_description: 'probe', tenant_id: 'default' })
})

describe('PATCH /api/approvals/:id in a db context that may not decide', () => {
  const refused: [string, <T>(fn: () => T) => T][] = [
    ['agent', (fn) => runAs.agent('agent-a', 'default', fn)],
    ['viewer', (fn) => runAs.viewer('probe-viewer', fn)],
    ['public', (fn) => runAs.public('probe-public', fn)],
  ]

  it.each(refused)('%s context: 403 with a hint, the approval stays pending', async (_name, open) => {
    const out = await patch(open, 'appr-1')
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: 'forbidden', hint: 'this credential cannot decide approvals' })
    expect(await getApproval('appr-1')).toMatchObject({ status: 'pending', resolved_by: null, resolved_via: null })
  })

  it.each(['rejected', 'timeout'])('the status %s is refused the same way', async (status) => {
    const out = await patch((fn) => runAs.agent('agent-a', 'default', fn), 'appr-1', status)
    expect(out.status).toBe(403)
    expect((await getApproval('appr-1'))?.status).toBe('pending')
  })

  it('control: the same request in the admin context decides it (200, approved)', async () => {
    const out = await patch((fn) => runAs.admin('probe-admin', fn), 'appr-1')
    expect(out.status).toBe(200)
    expect((await getApproval('appr-1'))?.status).toBe('approved')
  })
})
