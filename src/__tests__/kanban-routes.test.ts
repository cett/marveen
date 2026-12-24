import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { RouteContext } from '../web/routes/types.js'

vi.mock('../db.js', () => ({
  listKanbanCards: vi.fn().mockResolvedValue([]),
  countKanbanCards: vi.fn().mockResolvedValue(0),
  createKanbanCard: vi.fn().mockResolvedValue({ id: 'card1' }),
  updateKanbanCard: vi.fn().mockResolvedValue(true),
  deleteKanbanCard: vi.fn().mockResolvedValue(true),
  moveKanbanCard: vi.fn().mockResolvedValue(true),
  archiveKanbanCard: vi.fn().mockResolvedValue(true),
  unarchiveKanbanCard: vi.fn().mockResolvedValue(true),
  getKanbanComments: vi.fn().mockResolvedValue([]),
  addKanbanComment: vi.fn().mockResolvedValue({ id: 1 }),
  getKanbanCardEvents: vi.fn().mockResolvedValue([]),
  listKanbanProjects: vi.fn().mockResolvedValue([]),
  getKanbanCard: vi.fn().mockResolvedValue({ id: 'card1', title: 'Test', description: '', depth: 0, dispatched_at: null, assignee: null, project: null }),
  getChildCards: vi.fn().mockResolvedValue([]),
  getSubtree: vi.fn().mockResolvedValue([]),
  reparentKanbanCard: vi.fn().mockResolvedValue({ ok: true }),
  propagateStatus: vi.fn(),
  createKanbanSubtasks: vi.fn().mockResolvedValue(['SUB1', 'SUB2']),
  getDb: vi.fn().mockReturnValue({
    prepare: vi.fn().mockReturnValue({ all: vi.fn().mockReturnValue([]), get: vi.fn().mockReturnValue(null) }),
    transaction: vi.fn().mockImplementation((fn: () => any) => fn),
  }),
  createAgentMessage: vi.fn(),
  markKanbanCardDispatched: vi.fn().mockResolvedValue(true),
  releaseKanbanCardDispatch: vi.fn().mockResolvedValue(undefined),
  getKanbanSeqByIdPrefix: vi.fn().mockResolvedValue(null),
  listLabels: vi.fn().mockResolvedValue([{ id: 'lbl1', name: 'bug', color: '#e74c3c', tenant_id: 'default' }]),
  getLabel: vi.fn().mockResolvedValue({ id: 'lbl1', name: 'bug', color: '#e74c3c', tenant_id: 'default' }),
  createLabel: vi.fn().mockResolvedValue({ id: 'lbl1', name: 'bug', color: '#e74c3c', tenant_id: 'default' }),
  updateLabel: vi.fn().mockResolvedValue(true),
  deleteLabel: vi.fn().mockResolvedValue(true),
  addLabelToCard: vi.fn(),
  removeLabelFromCard: vi.fn().mockResolvedValue(true),
  getLabelsForAllCards: vi.fn().mockResolvedValue(new Map()),
  getLabelsForCard: vi.fn().mockResolvedValue([]),
  listArchivedKanbanCards: vi.fn().mockResolvedValue([]),
  searchKanbanCards: vi.fn().mockResolvedValue([]),
  revertIdeaFromKanban: vi.fn(),
}))
vi.mock('../web/kanban-ref-normalize.js', () => ({
  normalizeKanbanRefs: vi.fn().mockImplementation((s: string) => Promise.resolve(s)),
}))
vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: '/tmp/store' }))
vi.mock('../config.js', () => ({
  OWNER_NAME: 'Jonas',
  BOT_NAME: 'marveen',
  MAIN_AGENT_ID: 'marveen',
  STORE_DIR: '/tmp/store',
  WEB_HOST: 'localhost',
  WEB_PORT: 3420,
}))
vi.mock('../kanban-label-colors.js', () => ({
  getKanbanLabelColors: () => ['#e74c3c', '#3498db', '#2ecc71'],
}))
vi.mock('../web/agent-config.js', () => ({
  listAgentNames: vi.fn().mockReturnValue([]),
  readAgentDisplayName: vi.fn().mockReturnValue(''),
}))
vi.mock('../web/agent-process.js', () => ({
  isAgentRunning: vi.fn().mockReturnValue(false),
}))
vi.mock('../kanban-dispatch.js', () => ({
  resolveKanbanDispatchTarget: vi.fn().mockReturnValue(null),
}))
vi.mock('../web/llm-breakdown.js', () => ({
  generateBreakdown: vi.fn().mockResolvedValue({ subtasks: [{ title: 'Sub 1', description: '', assignee: null, priority: 'normal' }] }),
}))
vi.mock('../settings-store.js', () => ({
  getEffectiveSettingValue: vi.fn().mockReturnValue(100),
}))

vi.mock('../db/tenant-scoped.js', () => ({
  listTenantKanbanCards: vi.fn().mockResolvedValue([]),
  countTenantKanbanCards: vi.fn().mockResolvedValue(0),
  getTenantKanbanCard: vi.fn().mockResolvedValue(null),
}))

import * as db from '../db.js'
import * as tenantScoped from '../db/tenant-scoped.js'
import { tryHandleKanban } from '../web/routes/kanban.js'

function makeCtx(method: string, path: string, body?: object): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as any
  req.method = method
  req.headers = {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url, role: 'admin' } as RouteContext, out }
}

describe('tryHandleKanban', () => {
  it('GET /api/kanban returns card list', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('GET /api/kanban?status= returns the paginated per-column contract', async () => {
    vi.mocked(db.listKanbanCards).mockResolvedValueOnce([
      { id: 'card1', status: 'done' } as any,
    ])
    vi.mocked(db.countKanbanCards).mockResolvedValueOnce(47)
    const { ctx, out } = makeCtx('GET', '/api/kanban?status=done&limit=20&offset=20')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.items).toHaveLength(1)
    expect(out.body.total).toBe(47)
    expect(out.body.offset).toBe(20)
    expect(out.body.limit).toBe(20)
    expect(vi.mocked(db.listKanbanCards)).toHaveBeenCalledWith({ status: 'done', limit: 20, offset: 20 })
    expect(vi.mocked(db.countKanbanCards)).toHaveBeenCalledWith('done')
  })

  it('GET /api/kanban?status= defaults limit to 20 when omitted', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban?status=planned')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.limit).toBe(20)
    expect(out.body.offset).toBe(0)
  })

  it('GET /api/kanban?status= rejects an unknown status', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban?status=bogus')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(400)
    expect(out.body.field).toBe('status')
  })

  it('POST /api/kanban creates card', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban', { title: 'New task', status: 'planned' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
  })

  it('POST /api/kanban returns 500 on DB error without leaking exception text', async () => {
    const db = await import('../db.js')
    vi.mocked(db.createKanbanCard).mockImplementationOnce(() => { throw new Error('FK violation') })
    const { ctx, out } = makeCtx('POST', '/api/kanban', { title: 'x' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(500)
    expect(out.body.error).toBe('internal_error')
    // Raw DB exception text must never reach the HTTP response.
    expect(JSON.stringify(out.body)).not.toContain('FK violation')
  })

  it('PUT /api/kanban/:id updates card', async () => {
    const { ctx, out } = makeCtx('PUT', '/api/kanban/card1', { title: 'Updated' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('PUT /api/kanban/:id returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.updateKanbanCard).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('PUT', '/api/kanban/ghost', { title: 'x' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('DELETE /api/kanban/:id deletes card', async () => {
    const { ctx, out } = makeCtx('DELETE', '/api/kanban/card1')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('DELETE /api/kanban/:id returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.deleteKanbanCard).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('DELETE', '/api/kanban/ghost')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('POST /api/kanban/:id/move moves card to done', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/move', { status: 'done', sort_order: 1 })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('POST /api/kanban/:id/move to in_progress fires dispatch', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/move', { status: 'in_progress', sort_order: 1 })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('POST /api/kanban/:id/move returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.moveKanbanCard).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('POST', '/api/kanban/ghost/move', { status: 'done' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('POST /api/kanban/:id/archive archives card', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/archive')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('POST /api/kanban/:id/archive returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.archiveKanbanCard).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('POST', '/api/kanban/ghost/archive')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('GET /api/kanban/archived returns archived cards', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/archived')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.cards).toBeDefined()
  })

  it('GET /api/kanban/search returns an empty result below the 2-char minimum', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/search?q=a')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body).toEqual({ cards: [], total: 0, active_count: 0, archived_count: 0, q: 'a' })
  })

  it('GET /api/kanban/search delegates to searchKanbanCards and shapes the counts', async () => {
    const db = await import('../db.js')
    vi.mocked(db.searchKanbanCards).mockResolvedValueOnce([
      { id: 'card1', seq: 1, archived: false } as any,
      { id: 'card2', seq: 2, archived: true } as any,
    ])
    const { ctx, out } = makeCtx('GET', '/api/kanban/search?q=test')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body).toEqual({
      cards: [
        { id: 'card1', seq: 1, archived: false },
        { id: 'card2', seq: 2, archived: true },
      ],
      total: 2,
      active_count: 1,
      archived_count: 1,
      q: 'test',
    })
  })

  it('POST /api/kanban/:id/unarchive unarchives card', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/unarchive')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('POST /api/kanban/:id/unarchive returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.unarchiveKanbanCard).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('POST', '/api/kanban/ghost/unarchive')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('GET /api/kanban/:id/comments returns comment list', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/card1/comments')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('POST /api/kanban/:id/comments adds comment', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/comments', { author: 'agent-a', content: 'Done!' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('POST /api/kanban/:id/comments returns 400 when fields missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/comments', { author: 'agent-a' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(400)
  })

  it('GET /api/kanban/:id/events returns event list', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/card1/events')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('GET /api/kanban/assignees returns assignee list', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/assignees')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(Array.isArray(out.body)).toBe(true)
  })

  it('GET /api/kanban-projects returns project list', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban-projects')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('GET /api/kanban/labels returns label list', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/labels')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(Array.isArray(out.body)).toBe(true)
  })

  it('POST /api/kanban/labels creates label', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/labels', { name: 'bug' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.id).toBe('lbl1')
  })

  it('POST /api/kanban/labels returns 400 when name missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/labels', {})
    await tryHandleKanban(ctx)
    expect(out.status).toBe(400)
  })

  it('PUT /api/kanban/labels/:id updates label', async () => {
    const { ctx, out } = makeCtx('PUT', '/api/kanban/labels/lbl1', { name: 'feature' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('PUT /api/kanban/labels/:id returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.updateLabel).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('PUT', '/api/kanban/labels/ghost', { name: 'x' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('DELETE /api/kanban/labels/:id deletes label', async () => {
    const { ctx, out } = makeCtx('DELETE', '/api/kanban/labels/lbl1')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('DELETE /api/kanban/labels/:id returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.deleteLabel).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('DELETE', '/api/kanban/labels/ghost')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('GET /api/kanban/:id/labels returns card labels', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/card1/labels')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('POST /api/kanban/:id/labels adds label to card', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/labels', { labelId: 'lbl1' })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  describe('labels are tenant-scoped', () => {
    const asTenant = (ctx: RouteContext, tenantId: string): RouteContext => ({ ...ctx, role: 'agent', tenantId } as RouteContext)

    it('a scoped caller lists only its own tenant, an admin lists all', async () => {
      const { ctx } = makeCtx('GET', '/api/kanban/labels')
      await tryHandleKanban(asTenant(ctx, 'acme'))
      expect(db.listLabels).toHaveBeenLastCalledWith('acme')
      const admin = makeCtx('GET', '/api/kanban/labels')
      await tryHandleKanban(admin.ctx)
      expect(db.listLabels).toHaveBeenLastCalledWith(null)
    })

    it('a scoped caller creates the label in its own tenant', async () => {
      const { ctx } = makeCtx('POST', '/api/kanban/labels', { name: 'bug' })
      await tryHandleKanban(asTenant(ctx, 'acme'))
      expect(db.createLabel).toHaveBeenLastCalledWith(expect.objectContaining({ tenant_id: 'acme' }))
    })

    it('a label of another tenant is a 404 to rename, delete or attach', async () => {
      vi.mocked(db.updateLabel).mockClear()
      vi.mocked(db.deleteLabel).mockClear()
      vi.mocked(db.addLabelToCard).mockClear()
      for (const [method, path, body] of [
        ['PUT', '/api/kanban/labels/lbl1', { name: 'x' }],
        ['DELETE', '/api/kanban/labels/lbl1', undefined],
        ['POST', '/api/kanban/card1/labels', { labelId: 'lbl1' }],
      ] as const) {
        const { ctx, out } = makeCtx(method, path, body)
        await tryHandleKanban(asTenant(ctx, 'acme'))
        expect(out.status, `${method} ${path}`).toBe(404)
      }
      expect(db.updateLabel).not.toHaveBeenCalled()
      expect(db.deleteLabel).not.toHaveBeenCalled()
      expect(db.addLabelToCard).not.toHaveBeenCalled()
    })

    it('a card takes only labels of its own tenant, whoever attaches them', async () => {
      vi.mocked(db.addLabelToCard).mockClear()
      // The route reads the card twice: the existence check, then the tenant comparison.
      vi.mocked(db.getKanbanCard).mockReturnValueOnce({ id: 'card1', tenant_id: 'acme' } as any).mockReturnValueOnce({ id: 'card1', tenant_id: 'acme' } as any)
      const { ctx, out } = makeCtx('POST', '/api/kanban/card1/labels', { labelId: 'lbl1' })
      await tryHandleKanban(ctx)
      expect(out.status).toBe(400)
      expect(out.body.error).toBe('invalid_value')
      expect(db.addLabelToCard).not.toHaveBeenCalled()
    })
  })

  it('POST /api/kanban/:id/labels returns 404 when card not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getKanbanCard).mockReturnValueOnce(null as any)
    const { ctx, out } = makeCtx('POST', '/api/kanban/ghost/labels', { labelId: 'lbl1' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('POST /api/kanban/:id/labels returns 400 when labelId missing', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/labels', {})
    await tryHandleKanban(ctx)
    expect(out.status).toBe(400)
  })

  it('POST /api/kanban/:id/labels returns 404 when label not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getLabel).mockReturnValueOnce(null as any)
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/labels', { labelId: 'ghost' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('DELETE /api/kanban/:id/labels/:labelId removes label', async () => {
    const { ctx, out } = makeCtx('DELETE', '/api/kanban/card1/labels/lbl1')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('DELETE /api/kanban/:id/labels/:labelId returns 404 when not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.removeLabelFromCard).mockResolvedValueOnce(false)
    const { ctx, out } = makeCtx('DELETE', '/api/kanban/card1/labels/ghost')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('GET /api/kanban/:id/children returns children', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/card1/children')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('GET /api/kanban/:id/subtree returns tree', async () => {
    const { ctx, out } = makeCtx('GET', '/api/kanban/card1/subtree')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.status).toBe(200)
  })

  it('GET /api/kanban/:id/subtree returns 404 when card not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getKanbanCard).mockReturnValueOnce(null as any)
    const { ctx, out } = makeCtx('GET', '/api/kanban/ghost/subtree')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('PATCH /api/kanban/:id/parent reparents card', async () => {
    const { ctx, out } = makeCtx('PATCH', '/api/kanban/card1/parent', { parent_id: null })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('PATCH /api/kanban/:id/parent returns 400 on error', async () => {
    const db = await import('../db.js')
    vi.mocked(db.reparentKanbanCard).mockResolvedValueOnce({ ok: false, code: 'limit_exceeded', hint: 'Reparenting would exceed max depth of 3 levels' })
    const { ctx, out } = makeCtx('PATCH', '/api/kanban/card1/parent', { parent_id: 'other' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('limit_exceeded')
  })

  it('POST /api/kanban/:id/breakdown returns subtasks', async () => {
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/breakdown')
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.subtasks).toBeDefined()
  })

  it('POST /api/kanban/:id/breakdown returns 404 when card not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getKanbanCard).mockReturnValueOnce(null as any)
    const { ctx, out } = makeCtx('POST', '/api/kanban/ghost/breakdown')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('POST /api/kanban/:id/breakdown returns 409 when children exist', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getChildCards).mockResolvedValueOnce([{ id: 'sub1' } as any])
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/breakdown')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(409)
  })

  it('POST /api/kanban/:id/breakdown/accept creates subtasks', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getDb).mockReturnValueOnce({
      transaction: vi.fn().mockImplementation((fn: () => any) => () => ['sub1', 'sub2']),
    } as any)
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/breakdown/accept', {
      subtasks: [{ title: 'Sub', description: '', assignee: null, priority: 'normal' }],
    })
    expect(await tryHandleKanban(ctx)).toBe(true)
    expect(out.body.ok).toBe(true)
  })

  it('POST /api/kanban/:id/breakdown/accept returns 404 when card not found', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getKanbanCard).mockReturnValueOnce(null as any)
    const { ctx, out } = makeCtx('POST', '/api/kanban/ghost/breakdown/accept', { subtasks: [] })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('POST /api/kanban/:id/breakdown/accept returns 400 when depth 2', async () => {
    const db = await import('../db.js')
    vi.mocked(db.getKanbanCard).mockReturnValueOnce({ id: 'card1', depth: 2 } as any)
    const { ctx, out } = makeCtx('POST', '/api/kanban/card1/breakdown/accept', { subtasks: [{ title: 'x' }] })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(400)
  })

  it('returns false for unmatched route', async () => {
    const { ctx } = makeCtx('GET', '/api/other')
    expect(await tryHandleKanban(ctx)).toBe(false)
  })
})

// ── Tenant isolation (non-admin scoped callers) ───────────────────────────────

function makeScopedCtx(
  method: string,
  path: string,
  tenantId: string,
  body?: object,
): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  const req = new EventEmitter() as any
  req.method = method
  req.headers = {}
  setImmediate(() => { req.emit('data', buf); req.emit('end') })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: any) { try { out.body = JSON.parse(b?.toString() || 'null') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url, role: 'viewer', tenantId } as RouteContext, out }
}

describe('tryHandleKanban -- tenant isolation for scoped callers', () => {
  it('GET /api/kanban uses scoped list and does not call listKanbanCards', async () => {
    vi.mocked(db.listKanbanCards).mockClear()
    const { ctx, out } = makeScopedCtx('GET', '/api/kanban', 'acme')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(200)
    expect(vi.mocked(db.listKanbanCards)).not.toHaveBeenCalled()
    expect(vi.mocked(tenantScoped.listTenantKanbanCards)).toHaveBeenCalledWith('acme', undefined, undefined, undefined)
  })

  it('GET /api/kanban?status= uses scoped list/count for a tenant caller', async () => {
    vi.mocked(tenantScoped.listTenantKanbanCards).mockResolvedValueOnce([{ id: 'card1', title: 't', status: 'done', tenant_id: 'acme' }])
    vi.mocked(tenantScoped.countTenantKanbanCards).mockResolvedValueOnce(3)
    const { ctx, out } = makeScopedCtx('GET', '/api/kanban?status=done&limit=20&offset=0', 'acme')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(200)
    expect(out.body.items).toHaveLength(1)
    expect(out.body.total).toBe(3)
  })

  it('PUT /api/kanban/:id returns 404 when card does not belong to caller tenant', async () => {
    // the tenant-scoped card lookup finds nothing (mock default: null)
    const { ctx, out } = makeScopedCtx('PUT', '/api/kanban/card1', 'acme', { title: 'Updated' })
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })

  it('DELETE /api/kanban/:id returns 404 when card does not belong to caller tenant', async () => {
    const { ctx, out } = makeScopedCtx('DELETE', '/api/kanban/card1', 'acme')
    await tryHandleKanban(ctx)
    expect(out.status).toBe(404)
  })
})
