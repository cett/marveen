import { randomUUID } from 'node:crypto'
import { MAIN_AGENT_ID, BOT_NAME } from '../../config.js'
import { listIdeas, getIdeaStatusCounts, createIdea, updateIdea, updateIdeaWithStatusLog, deleteIdea, listIdeaCategories, promoteIdeaToKanban, getIdeaById, getIdeaComments, addIdeaComment, getIdeaStatusLog, type NewKanbanCard } from '../../db.js'
import { generateBreakdown } from '../llm-breakdown.js'
import { logger } from '../../logger.js'
import { readBody, json } from '../http-helpers.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { parsePagination } from '../utils/pagination.js'
import type { RouteContext } from './types.js'

type IdeaRow = import('../../db.js').IdeaBoxRow

const VALID_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent'])

// Tenant-IDOR guard (backend half; migration 0049
// adds idea_box.tenant_id). Mirrors kanban.ts's effectiveTenantId: admin with
// no ?tenant= sees every tenant, admin with ?tenant=<id> narrows to one,
// every other role is locked to its own tenant.
function effectiveIdeaTenant(ctx: RouteContext): string | null {
  const isAdmin = ctx.role === 'admin'
  if (isAdmin) return ctx.url.searchParams.get('tenant') ?? null
  return ctx.tenantId ?? 'default'
}

export async function tryHandleIdeas(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx
  const isAdmin = ctx.role === 'admin'
  const effectiveTenantId = effectiveIdeaTenant(ctx)

  // Configurable stale threshold -- ideas with status 'new' older than this many days
  // are flagged with stale:true in the list response. Read live through the settings
  // layer (system_config DB > .env > default) so a Settings-page change applies
  // without a restart.
  const IDEA_STALE_DAYS = Math.max(1, Number(getEffectiveSettingValue('IDEA_STALE_DAYS')) || 7)

  if (path === '/api/ideas' && method === 'GET') {
    const status = url.searchParams.get('status') || undefined
    const category = url.searchParams.get('category') || undefined
    const page = parsePagination(url.searchParams, res, { defaultLimit: 25, maxLimit: 100 })
    if (!page) return true
    const { limit, offset } = page
    const { items, total } = await listIdeas({ status, category, tenantId: effectiveTenantId ?? undefined, limit, offset })
    const staleCutoff = Math.floor(Date.now() / 1000) - IDEA_STALE_DAYS * 86400
    const ideas = items.map(i => ({ ...i, stale: i.status === 'new' && i.updated_at < staleCutoff }))
    const counts = await getIdeaStatusCounts(effectiveTenantId ?? undefined)
    json(res, { ideas, total, offset, limit, counts })
    return true
  }

  if (path === '/api/ideas/categories' && method === 'GET') {
    json(res, await listIdeaCategories())
    return true
  }

  if (path === '/api/ideas' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as {
      title: string
      description?: string
      category?: string
      source?: string
      impact?: number | null
      effort?: number | null
    }
    if (!data.title) { json(res, { error: 'required', field: 'title', hint: 'title required' }, 400); return true }
    // Same 1-5 validation as PUT -- previously POST silently dropped these fields
    let impact: number | null = null
    if (data.impact !== undefined && data.impact !== null) {
      const v = Math.round(Number(data.impact))
      if (!Number.isFinite(v) || v < 1 || v > 5) { json(res, { error: 'invalid_value', field: 'impact', hint: 'impact must be 1-5 or null' }, 400); return true }
      impact = v
    }
    let effort: number | null = null
    if (data.effort !== undefined && data.effort !== null) {
      const v = Math.round(Number(data.effort))
      if (!Number.isFinite(v) || v < 1 || v > 5) { json(res, { error: 'invalid_value', field: 'effort', hint: 'effort must be 1-5 or null' }, 400); return true }
      effort = v
    }
    const id = randomUUID().slice(0, 8)
    await createIdea({
      id,
      title: data.title,
      description: data.description ?? null,
      category: data.category ?? 'Egyéb',
      status: 'new',
      source: data.source ?? 'manual',
      kanban_id: null,
      impact,
      effort,
      tenant_id: effectiveTenantId ?? 'default',
    })
    json(res, { ok: true, id })
    return true
  }

  const ideaMatch = path.match(/^\/api\/ideas\/([^/]+)$/)

  if (ideaMatch && method === 'PUT') {
    const id = decodeURIComponent(ideaMatch[1])
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as {
      title?: string
      description?: string
      category?: string
      status?: IdeaRow['status']
      kanban_id?: string
      impact?: number | null
      effort?: number | null
    }
    // Coerce impact/effort to int or null -- reject values outside 1-5
    if (data.impact !== undefined && data.impact !== null) {
      const v = Math.round(Number(data.impact))
      if (!Number.isFinite(v) || v < 1 || v > 5) { json(res, { error: 'invalid_value', field: 'impact', hint: 'impact must be 1-5 or null' }, 400); return true }
      data.impact = v
    }
    if (data.effort !== undefined && data.effort !== null) {
      const v = Math.round(Number(data.effort))
      if (!Number.isFinite(v) || v < 1 || v > 5) { json(res, { error: 'invalid_value', field: 'effort', hint: 'effort must be 1-5 or null' }, 400); return true }
      data.effort = v
    }
    const current = await getIdeaById(id)
    // Non-admin callers may only see/mutate ideas belonging to their own
    // tenant -- a cross-tenant id 404s rather than 403ing, so a probing
    // caller can't distinguish "not mine" from "doesn't exist" (kanban.ts
    // update/delete guard follows the same convention).
    if (!current || (!isAdmin && current.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    let changed: boolean
    if (data.status && data.status !== current.status) {
      changed = await updateIdeaWithStatusLog(id, data, { from: current.status, to: data.status, actor: MAIN_AGENT_ID })
    } else {
      changed = await updateIdea(id, data)
    }
    if (changed) {
      json(res, { ok: true })
      return true
    }
    json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404)
    return true
  }

  if (ideaMatch && method === 'DELETE') {
    const id = decodeURIComponent(ideaMatch[1])
    const current = await getIdeaById(id)
    if (!current || (!isAdmin && current.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    if (await deleteIdea(id, ctx.tokenAgentId)) { json(res, { ok: true }); return true }
    json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404)
    return true
  }

  // Idea comments
  const commentsMatch = path.match(/^\/api\/ideas\/([^/]+)\/comments$/)

  if (commentsMatch && method === 'GET') {
    const ideaId = decodeURIComponent(commentsMatch[1])
    const idea = await getIdeaById(ideaId)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    json(res, { comments: await getIdeaComments(ideaId) })
    return true
  }

  if (commentsMatch && method === 'POST') {
    const ideaId = decodeURIComponent(commentsMatch[1])
    const idea = await getIdeaById(ideaId)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    const body = await readBody(req)
    const { author, content } = JSON.parse(body.toString()) as { author?: string; content?: string }
    if (!content || typeof content !== 'string' || !content.trim()) {
      json(res, { error: 'required', field: 'content', hint: 'content required' }, 400); return true
    }
    const comment = await addIdeaComment(ideaId, author?.trim() || MAIN_AGENT_ID, content.trim())
    json(res, { ok: true, comment })
    return true
  }

  // Promote idea to kanban card
  const promoteMatch = path.match(/^\/api\/ideas\/([^/]+)\/promote$/)
  if (promoteMatch && method === 'POST') {
    const ideaId = decodeURIComponent(promoteMatch[1])
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as { phase?: 'detail' | 'plan' }
    const phase = data.phase ?? 'detail'

    const idea = await getIdeaById(ideaId)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }

    const cardId = randomUUID().slice(0, 8)
    const status = phase === 'plan' ? 'planned' : 'waiting'
    const title = phase === 'plan' ? idea.title : `[Részlet kidolgozás] ${idea.title}`
    // The card and the idea's status change are one transaction: no orphan card when the second step fails.
    const promoted = await promoteIdeaToKanban(ideaId, [{
      id: cardId,
      title,
      description: idea.description ?? '',
      status,
      priority: 'normal',
      assignee: BOT_NAME,
      project: 'Fejlesztési ötletek',
    }], { from: idea.status, actor: MAIN_AGENT_ID, note: `promote:${phase}` })
    if (!promoted) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    json(res, { ok: true, kanban_id: cardId })
    return true
  }

  // AI breakdown: elaborate the idea into 3-5 assignable subtasks (no DB write
  // yet -- the user approves per-subtask in the UI, then calls promote-breakdown).
  const breakdownMatch = path.match(/^\/api\/ideas\/([^/]+)\/breakdown$/)
  if (breakdownMatch && method === 'POST') {
    const ideaId = decodeURIComponent(breakdownMatch[1])
    const idea = await getIdeaById(ideaId)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    try {
      const result = await generateBreakdown(idea.title, idea.description)
      json(res, { subtasks: result.subtasks })
    } catch (err) {
      logger.error({ err, ideaId }, 'Idea breakdown generation failed')
      json(res, { error: 'internal_error', hint: 'Breakdown generation failed' }, 500)
    }
    return true
  }

  // Promote an idea via approved breakdown: create a parent card from the idea +
  // one child card per approved subtask (assignee + priority), mark idea 'kanban'.
  const promoteBreakdownMatch = path.match(/^\/api\/ideas\/([^/]+)\/promote-breakdown$/)
  if (promoteBreakdownMatch && method === 'POST') {
    const ideaId = decodeURIComponent(promoteBreakdownMatch[1])
    const idea = await getIdeaById(ideaId)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    const body = await readBody(req)
    const { subtasks, success_criteria } = JSON.parse(body.toString()) as {
      subtasks: Array<{ title: string; description?: string; assignee?: string | null; priority?: string }>
      success_criteria?: string
    }
    if (!Array.isArray(subtasks) || subtasks.length === 0) {
      json(res, { error: 'required', field: 'subtasks', hint: 'Legalább egy jóváhagyott alfeladat kötelező' }, 400)
      return true
    }
    const baseDesc = idea.description ?? ''
    const parentDesc = success_criteria?.trim()
      ? `${baseDesc}\n\n## Siker-kritérium\n${success_criteria.trim()}`.trimStart()
      : baseDesc
    const parentId = randomUUID().slice(0, 8)
    const cards: NewKanbanCard[] = [{
      id: parentId,
      title: idea.title,
      description: parentDesc,
      status: 'planned',
      priority: 'normal',
      assignee: BOT_NAME,
      project: 'Fejlesztési ötletek',
    }]
    for (const st of subtasks) {
      if (!st.title) continue
      cards.push({
        id: randomUUID().slice(0, 8),
        title: String(st.title).slice(0, 120),
        description: (st.description ?? '').slice(0, 500),
        status: 'planned',
        priority: (st.priority && VALID_PRIORITIES.has(st.priority) ? st.priority : 'normal') as 'low' | 'normal' | 'high' | 'urgent',
        assignee: st.assignee || BOT_NAME,
        project: 'Fejlesztési ötletek',
        parent_id: parentId,
      })
    }
    const childCount = cards.length - 1
    // Parent, children and the idea's status change are one transaction: one failing child leaves nothing behind.
    const promoted = await promoteIdeaToKanban(ideaId, cards, { from: idea.status, actor: MAIN_AGENT_ID, note: `promote-breakdown:${childCount} subtasks` })
    if (!promoted) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    json(res, { ok: true, parent_id: parentId, child_count: childCount })
    return true
  }

  // Manual revert: kanban -> reviewed (clears kanban_id)
  const revertMatch = path.match(/^\/api\/ideas\/([^/]+)\/revert$/)
  if (revertMatch && method === 'POST') {
    const id = decodeURIComponent(revertMatch[1])
    const idea = await getIdeaById(id)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    if (idea.status !== 'kanban') { json(res, { error: 'invalid_value', field: 'status', hint: 'Csak kanban státuszú ötlet vonható vissza' }, 400); return true }
    await updateIdeaWithStatusLog(id, { status: 'reviewed', kanban_id: null }, { from: 'kanban', to: 'reviewed', actor: MAIN_AGENT_ID, note: 'Manuális visszavonás' })
    json(res, { ok: true })
    return true
  }

  // Status audit log for an idea
  const statusLogMatch = path.match(/^\/api\/ideas\/([^/]+)\/status-log$/)
  if (statusLogMatch && method === 'GET') {
    const ideaId = decodeURIComponent(statusLogMatch[1])
    const idea = await getIdeaById(ideaId)
    if (!idea || (!isAdmin && idea.tenant_id !== effectiveTenantId)) { json(res, { error: 'not_found', hint: 'Ötlet nem található' }, 404); return true }
    json(res, { log: await getIdeaStatusLog(ideaId) })
    return true
  }

  return false
}
