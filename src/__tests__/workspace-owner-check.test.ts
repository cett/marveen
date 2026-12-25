// Owner check of the workspace documents against a real database: inside one tenant only the owning agent
// deletes, patches and overwrites (same doc_key) its document. A refused call leaves the row as it was.
// The route is driven in the db context the dashboard opens around a request, so the run as the app role
// (row-level security) sees what a live request sees.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { RouteContext } from '../web/routes/types.js'
import { saveWorkspaceDoc } from '../db/workspace.js'
import { tryHandleWorkspace } from '../web/routes/workspace.js'
import { asSystem, inRequestContext } from './helpers/as-admin.js'
import { useTestDb, seedDbx } from './helpers/with-test-db.js'

// The embedding index is not the subject here and would call a model.
vi.mock('../db/workspace.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db/workspace.js')>()),
  storeWorkspaceDocEmbedding: vi.fn().mockResolvedValue(undefined),
}))

const { dbx } = useTestDb()

type Caller = Pick<RouteContext, 'role' | 'auth' | 'tokenAgentId' | 'tenantId'>
const token = (tokenName: string): RouteContext['auth'] => ({ kind: 'token', tokenName }) as RouteContext['auth']
const OWNER: Caller = { auth: token('a'), role: 'fleet_agent', tokenAgentId: 'agent-a', tenantId: 'default' }
const FOREIGN: Caller = { auth: token('b'), role: 'fleet_agent', tokenAgentId: 'agent-b', tenantId: 'default' }
const MAIN: Caller = { auth: token('main'), role: 'admin', tokenAgentId: 'main-agent', tenantId: null }
const OPERATOR: Caller = { auth: token('operator'), role: 'admin', tokenAgentId: undefined, tenantId: null }
const TENANT_TOKEN: Caller = { auth: token('tenant'), role: 'agent', tokenAgentId: undefined, tenantId: 'default' }
const OTHER_CASE: Caller = { ...OWNER, tokenAgentId: 'Agent-A' }

async function call(method: string, path: string, caller: Caller, body?: object) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []) as any
  req.method = method
  req.headers = {}
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { out.body = JSON.parse(b?.toString() || 'null') },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  const ctx = { req, res, path: url.pathname, method, url, ...caller } as unknown as RouteContext
  expect(await inRequestContext(ctx, () => tryHandleWorkspace(ctx))).toBe(true)
  return out
}

/** Every column a write could touch, read past the policies. */
const rows = () => asSystem(() => seedDbx(dbx).all<Record<string, unknown>>(
  'SELECT id, agent_id, doc_key, title, content, type, task_ref, updated_at FROM workspace_docs ORDER BY id',
))

let id = ''
beforeEach(async () => {
  const doc = await asSystem(() => saveWorkspaceDoc({
    agent_id: 'agent-a', tenant_id: 'default', doc_key: 'plan/one', title: 'Original', content: 'original body',
    content_blob: null, content_type: 'text', type: 'plan', task_ref: null,
  }))
  id = doc.id
})

const writes = [
  { name: 'DELETE', ok: 200, send: (c: Caller) => call('DELETE', `/api/workspace/${id}`, c) },
  { name: 'PATCH', ok: 200, send: (c: Caller) => call('PATCH', `/api/workspace/${id}`, c, { content: 'replaced' }) },
  { name: 'save by key', ok: 201, send: (c: Caller) => call('POST', '/api/workspace', c, { agent_id: 'agent-a', doc_key: 'plan/one', title: 'Replaced', content: 'replaced' }) },
]

describe.each(writes)('workspace $name', ({ name, ok, send }) => {
  it.each([
    ['another agent', FOREIGN], ['the main agent token', MAIN],
    ['a tenant token that names no agent', TENANT_TOKEN], ['the owner id in another letter case', OTHER_CASE],
  ] as const)('by %s is 403 and leaves the row unchanged', async (_who, caller) => {
    const before = await rows()
    const out = await send(caller)
    expect(out.status).toBe(403)
    expect(out.body).toMatchObject({ error: 'forbidden', code: 'not_document_owner' })
    expect(await rows()).toEqual(before)
  })

  it.each([['the owner', OWNER], ['the operator', OPERATOR]] as const)('by %s goes through', async (_who, caller) => {
    const out = await send(caller)
    expect(out.status).toBe(ok)
    const after = await rows()
    if (name === 'DELETE') expect(after).toEqual([])
    else expect(after).toEqual([expect.objectContaining({ id, agent_id: 'agent-a', content: 'replaced' })])
  })
})

it('a save under another agent id creates no document in its name', async () => {
  const before = await rows()
  const out = await call('POST', '/api/workspace', FOREIGN, { agent_id: 'agent-a', doc_key: 'plan/two', title: 'Forged', content: 'x' })
  expect(out.status).toBe(403)
  expect(await rows()).toEqual(before)
})
