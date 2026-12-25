// workspace.ts — /api/workspace CRUD for fleet-agent working documents.
//
// RBAC: GET = memories:read, POST/PATCH/DELETE = memories:write.
// Write access is restricted to fleet-agent callers (auth.kind === 'token').
// Session (user-token) callers get 403 on create and patch.
// Inside a tenant only the owning agent changes, overwrites or deletes its document (mayChangeDoc);
// reads stay open across agents for handoffs.
//
// No SUSPICIOUS_PATTERNS filter -- workspace_docs accepts source code and
// incident reports that legitimately contain `rm -rf`, `bash -c`, etc.
// The only producer is a fleet agent; the trust boundary is the auth gate.

import { readBody, json } from '../http-helpers.js'
import { logger } from '../../logger.js'
import {
  saveWorkspaceDoc, getWorkspaceDoc, getWorkspaceDocBlob,
  listWorkspaceDocs, countWorkspaceDocs, searchWorkspaceDocsPage, patchWorkspaceDoc, deleteWorkspaceDoc,
  peekWorkspaceDoc, storeWorkspaceDocEmbedding, WORKSPACE_DOC_SIZE_LIMITS,
  type WorkspaceDocType, type WorkspaceContentType,
} from '../../db/workspace.js'
import type { RouteContext } from './types.js'

import { noteTenantResolved } from '../../db/context.js'
const VALID_TYPES = new Set<WorkspaceDocType>(['plan', 'brief', 'report', 'notes'])
const VALID_CONTENT_TYPES = new Set<WorkspaceContentType>(['text', 'code', 'binary'])

function agentOnly(ctx: RouteContext): boolean {
  return ctx.auth?.kind === 'token'
}

// Who may change or delete a workspace document: the agent that owns it. A principal whose token names
// an agent is that agent, the main agent's admin token included. A principal that names no agent and
// holds the admin role (dashboard login, browser token, operator or file token) is the operator.
// Always on: TOKEN_IDENTITY_MODE does not switch it.
function mayChangeDoc(ctx: RouteContext, ownerAgentId: string): boolean {
  if (ctx.tokenAgentId) return ctx.tokenAgentId === ownerAgentId
  return ctx.role === 'admin'
}

function refuseForeignDoc(ctx: RouteContext, ownerAgentId: string, id?: string): true {
  logger.warn({ id, owner: ownerAgentId, caller: ctx.tokenAgentId ?? null, role: ctx.role }, 'workspace_doc write refused: not the owner')
  json(ctx.res, { error: 'forbidden', code: 'not_document_owner', hint: 'Only the owner agent may change or delete this document' }, 403)
  return true
}

// Longest search box content accepted; a longer one is not a search for words.
const MAX_SEARCH_QUERY_CHARS = 200

function effectiveTenant(ctx: RouteContext): string | null {
  const isAdmin = ctx.role === 'admin'
  return noteTenantResolved(isAdmin
    ? (ctx.url.searchParams.get('tenant') ?? null)
    : (ctx.tenantId ?? 'default'))
}

export async function tryHandleWorkspace(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method, url } = ctx

  if (!path.startsWith('/api/workspace')) return false

  // ── GET /api/workspace — list ───────────────────────────────────────────────
  if (path === '/api/workspace' && method === 'GET') {
    const tenantId = effectiveTenant(ctx)

    // Unlike the other paginated list endpoints, an OMITTED ?limit here keeps
    // its historical meaning of "unbounded" rather than falling back to a
    // default page size. Several skills (fleet-diagram-iterate,
    // fleet-consensus-concept, ui-terv-artifact-approval) do
    // GET /api/workspace?task_ref=...&type=... / ?doc_key=... programmatically
    // and rely on getting every matching doc back, not a truncated first
    // page -- silently defaulting to e.g. 20 would break that contract for
    // any agent-to-agent handoff that has accumulated more docs than the
    // default. The dashboard frontend always sends an explicit ?limit itself
    // (see workspace-docs.js), so it gets real pagination without the
    // programmatic callers being affected.
    const limitRaw = url.searchParams.get('limit')
    let limit: number | undefined
    if (limitRaw !== null) {
      limit = Math.min(parseInt(limitRaw, 10), 100)
      if (isNaN(limit) || limit < 1) {
        json(res, { error: 'invalid_value', field: 'limit', hint: 'Invalid "limit" parameter' }, 400)
        return true
      }
    }
    const offsetRaw = url.searchParams.get('offset')
    const offset = offsetRaw ? parseInt(offsetRaw, 10) : 0
    if (isNaN(offset) || offset < 0) {
      json(res, { error: 'invalid_value', field: 'offset', hint: 'Invalid "offset" parameter' }, 400)
      return true
    }

    const filter = {
      agentId:      url.searchParams.get('agent') ?? undefined,
      tenantId:     tenantId ?? undefined,
      type:         (url.searchParams.get('type') as WorkspaceDocType | null) ?? undefined,
      contentType:  (url.searchParams.get('content_type') as WorkspaceContentType | null) ?? undefined,
      taskRef:      url.searchParams.get('task_ref') ?? undefined,
      docKey:       url.searchParams.get('doc_key') ?? undefined,
      docKeyPrefix: url.searchParams.get('doc_key_prefix') ?? undefined,
      metaOnly:     url.searchParams.get('meta_only') === 'true',
    }
    // ?q= switches the list to a content search (title + body, every word required, best match first). The same
    // filters, the tenant scope and the paging apply; items carry metadata and a snippet instead of the body.
    const q = url.searchParams.get('q')?.trim()
    if (q) {
      if (q.length > MAX_SEARCH_QUERY_CHARS) {
        json(res, { error: 'invalid_value', field: 'q', hint: `"q" is at most ${MAX_SEARCH_QUERY_CHARS} characters` }, 400)
        return true
      }
      const found = await searchWorkspaceDocsPage(q, { ...filter, limit, offset })
      json(res, { items: found.items, total: found.total, offset, limit: limit ?? null })
      return true
    }
    const docs = await listWorkspaceDocs({ ...filter, limit, offset })
    const total = await countWorkspaceDocs(filter)
    json(res, { items: docs, total, offset, limit: limit ?? null })
    return true
  }

  // ── POST /api/workspace — create / UPSERT ──────────────────────────────────
  if (path === '/api/workspace' && method === 'POST') {
    if (!agentOnly(ctx)) {
      json(res, { error: 'forbidden', hint: 'Only fleet agent tokens may write workspace docs' }, 403)
      return true
    }

    const body = await readBody(req)
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(body.toString()) } catch {
      json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400); return true
    }

    // agent_id comes from the body and is held to the token's agent below (mayChangeDoc): the upsert key
    // is (agent_id, doc_key), so this covers overwriting a document and creating one under another name.
    const agentId  = typeof parsed.agent_id === 'string'    ? parsed.agent_id.trim()    : ''
    const title     = typeof parsed.title === 'string'       ? parsed.title.trim()       : ''
    const contentRaw = typeof parsed.content === 'string'    ? parsed.content            : null
    const docKey    = typeof parsed.doc_key === 'string'     ? parsed.doc_key.trim()     : null
    const taskRef   = typeof parsed.task_ref === 'string'    ? parsed.task_ref.trim()    : null
    const contentType = (typeof parsed.content_type === 'string' ? parsed.content_type : 'text') as WorkspaceContentType
    const docType   = (typeof parsed.type === 'string'       ? parsed.type             : 'plan') as WorkspaceDocType

    if (!agentId) { json(res, { error: 'required', field: 'agent_id' }, 400); return true }
    if (!mayChangeDoc(ctx, agentId)) return refuseForeignDoc(ctx, agentId)
    if (!title)  { json(res, { error: 'required', field: 'title' }, 400); return true }
    if (!VALID_CONTENT_TYPES.has(contentType)) {
      json(res, { error: 'invalid_value', field: 'content_type', hint: `Allowed: ${[...VALID_CONTENT_TYPES].join(', ')}` }, 400)
      return true
    }
    if (!VALID_TYPES.has(docType)) {
      json(res, { error: 'invalid_value', field: 'type', hint: `Allowed: ${[...VALID_TYPES].join(', ')}` }, 400)
      return true
    }

    let contentBlob: Buffer | null = null
    let effectiveContent: string | null = contentRaw

    if (contentType === 'binary') {
      const b64 = typeof parsed.content_blob_b64 === 'string' ? parsed.content_blob_b64 : null
      if (!b64) {
        json(res, { error: 'required', field: 'content_blob_b64', hint: 'binary content_type requires base64-encoded content_blob_b64' }, 400)
        return true
      }
      try { contentBlob = Buffer.from(b64, 'base64') } catch {
        json(res, { error: 'invalid_value', field: 'content_blob_b64', hint: 'Failed to decode base64' }, 400); return true
      }
    }

    const sizeBytes = effectiveContent
      ? Buffer.byteLength(effectiveContent, 'utf8')
      : (contentBlob ? contentBlob.byteLength : 0)
    const limit = WORKSPACE_DOC_SIZE_LIMITS[contentType]
    if (sizeBytes > limit) {
      json(res, { error: 'limit_exceeded', field: 'content', hint: `${contentType} content limit is ${limit} bytes` }, 413)
      return true
    }

    const tenantId = effectiveTenant(ctx) ?? 'default'
    try {
      const doc = await saveWorkspaceDoc({
        agent_id: agentId, tenant_id: tenantId, doc_key: docKey,
        title, content: effectiveContent, content_blob: contentBlob,
        content_type: contentType, type: docType, task_ref: taskRef,
      })
      logger.info({ agent_id: agentId, id: doc.id, doc_key: docKey }, 'workspace_doc saved')
      // Fire-and-forget: index title+content embedding for hybrid search.
      if (contentType !== 'binary' && effectiveContent) {
        storeWorkspaceDocEmbedding(doc.id, agentId, tenantId, `${title} ${effectiveContent}`)
          .catch(() => { /* non-critical */ })
      }
      json(res, doc, 201)
    } catch (err) {
      logger.error({ err }, 'workspace_doc save failed')
      json(res, { error: 'internal_error' }, 500)
    }
    return true
  }

  // ── GET /api/workspace/:id ─────────────────────────────────────────────────
  const idMatch = path.match(/^\/api\/workspace\/([^/]+)$/)
  if (idMatch && method === 'GET') {
    const id = idMatch[1]
    // Peek first (no last_accessed_at side-effect) so the tenant gate runs
    // before we touch the row; return 404 on mismatch to avoid ID enumeration.
    const meta = await peekWorkspaceDoc(id)
    if (!meta) { json(res, { error: 'not_found', field: 'id' }, 404); return true }
    if (ctx.role !== 'admin' && meta.tenant_id !== (ctx.tenantId ?? 'default')) {
      json(res, { error: 'not_found', field: 'id' }, 404); return true
    }

    // Gate passed — full fetch (bumps last_accessed_at).
    const doc = (await getWorkspaceDoc(id))!
    if (doc.content_type === 'binary') {
      const blob = await getWorkspaceDocBlob(id)
      json(res, { ...doc, content_blob_b64: blob ? blob.toString('base64') : null })
    } else {
      json(res, doc)
    }
    return true
  }

  // ── PATCH /api/workspace/:id ───────────────────────────────────────────────
  if (idMatch && method === 'PATCH') {
    if (!agentOnly(ctx)) {
      json(res, { error: 'forbidden', hint: 'Only fleet agent tokens may write workspace docs' }, 403)
      return true
    }

    const id = idMatch[1]
    const meta = await peekWorkspaceDoc(id)
    if (!meta) { json(res, { error: 'not_found', field: 'id' }, 404); return true }
    // Tenant gate: non-admin fleet agents may only patch docs in their own tenant.
    if (ctx.role !== 'admin' && meta.tenant_id !== (ctx.tenantId ?? 'default')) {
      json(res, { error: 'not_found', field: 'id' }, 404); return true
    }
    if (!mayChangeDoc(ctx, meta.agent_id)) return refuseForeignDoc(ctx, meta.agent_id, id)
    // Shadow existing for title fallback and size-limit check (no last_accessed_at bump).
    const existing = { ...meta } as { title: string; content_type: WorkspaceContentType }

    const body = await readBody(req)
    let parsed: Record<string, unknown>
    try { parsed = JSON.parse(body.toString()) } catch {
      json(res, { error: 'parse_error', hint: 'Invalid JSON body' }, 400); return true
    }

    const patch: Parameters<typeof patchWorkspaceDoc>[1] = {}
    if ('title' in parsed)    patch.title    = String(parsed.title ?? '').trim() || existing.title
    if ('content' in parsed)  patch.content  = typeof parsed.content === 'string' ? parsed.content : null
    if ('type' in parsed) {
      const t = parsed.type as WorkspaceDocType
      if (!VALID_TYPES.has(t)) {
        json(res, { error: 'invalid_value', field: 'type' }, 400); return true
      }
      patch.type = t
    }
    if ('task_ref' in parsed) patch.task_ref = typeof parsed.task_ref === 'string' ? parsed.task_ref : null

    if (Object.keys(patch).length === 0) {
      json(res, { error: 'required', hint: 'At least one field required' }, 400); return true
    }

    if ('content' in patch && patch.content !== null && patch.content !== undefined) {
      const limit = WORKSPACE_DOC_SIZE_LIMITS[existing.content_type]
      const size = Buffer.byteLength(patch.content, 'utf8')
      if (size > limit) {
        json(res, { error: 'limit_exceeded', field: 'content', hint: `Limit is ${limit} bytes` }, 413)
        return true
      }
    }

    const updated = await patchWorkspaceDoc(id, patch)
    if (!updated) { json(res, { error: 'not_found', field: 'id' }, 404); return true }
    // Fire-and-forget: re-index the embedding only when the embedded text
    // (title/content) actually changed, not on metadata-only patches.
    if (existing.content_type !== 'binary' && ('title' in patch || 'content' in patch) && updated.content) {
      storeWorkspaceDocEmbedding(updated.id, meta.agent_id, meta.tenant_id, `${updated.title} ${updated.content}`)
        .catch(() => { /* non-critical */ })
    }
    json(res, updated)
    return true
  }

  // ── DELETE /api/workspace/:id ──────────────────────────────────────────────
  if (idMatch && method === 'DELETE') {
    if (!agentOnly(ctx) && ctx.role !== 'admin') {
      json(res, { error: 'forbidden', hint: 'Only fleet agent tokens or admin users may delete workspace docs' }, 403)
      return true
    }

    const id = idMatch[1]
    // Peek first — no last_accessed_at side-effect, tenant gate before delete.
    const meta = await peekWorkspaceDoc(id)
    if (!meta) { json(res, { error: 'not_found', field: 'id' }, 404); return true }
    // Tenant gate: non-admin may not delete docs from another tenant.
    if (ctx.role !== 'admin' && meta.tenant_id !== (ctx.tenantId ?? 'default')) {
      json(res, { error: 'not_found', field: 'id' }, 404); return true
    }
    if (!mayChangeDoc(ctx, meta.agent_id)) return refuseForeignDoc(ctx, meta.agent_id, id)

    await deleteWorkspaceDoc(id)
    logger.info({ id, agent_id: meta.agent_id }, 'workspace_doc deleted')
    json(res, { ok: true })
    return true
  }

  return false
}
