// db/workspace.ts — DB helpers for workspace_docs.
//
// App-level vec sync follows the vec_memories pattern (db.ts:2798):
// NO database triggers. Vec operations are fire-and-forget when the extension
// is available; missing extension = silent skip.
//
// Size limits (enforced at the route layer, not here):
//   text   ≤ 2 MB
//   code   ≤ 4 MB
//   binary ≤ 16 MB

import { randomBytes } from 'node:crypto'
import { dbx, dbxDialect, type Tx } from './facade.js'
import { advisoryKeyOf, advisoryLockKeyed, forUpdate, likeNoCase } from './dialect.js'
import { likePrefix } from './like.js'
import { blobToVectorLiteral, generateEmbedding, floatsToBlob } from './vector.js'
import { logger } from '../logger.js'
import { ftsEscape, ftsAllTerms, FTS_MATCH, PG_FTS_CONFIG, PG_PHRASE_VERIFY_CHARS, pgRankSql, pgCandidateTsq, pgPhraseIn, pgWordsAnd } from './fts.js'

// -- PostgreSQL search (phase 3, c5; 6a W2) ----------------------------------------------------------------------------
// The query is a tsquery over the generated index (migration 0006). The candidate is the position-free tsquery of the
// whole text (every lexeme ANDed, pgCandidateTsq); the phrase search then checks the phrase on the normalized text of
// each candidate (pgPhraseIn), the list search needs no further check. The snippet is computed on the rows of the page
// only: the search picks the page in an inner query, the headline is added in the outer one. The text of the headline is
// the normalized text (punctuation becomes spaces).

/**
 * The phrase check of one text (`q`) on a workspace document: a whole-word run of the title, or of the content (each part on
 * its own; a binary content is no text). The phrase search uses it with the whole text, the list search with each word.
 */
function pgInTitleOrContent(q: string): { sql: string; params: unknown[] } {
  const content = `CASE WHEN wd.content_type = 'binary' THEN '' ELSE coalesce(wd.content, '') END`
  const t = pgPhraseIn('wd.title', q)
  const c = pgPhraseIn(content, q)
  return { sql: `((${t.sql}) OR (${c.sql}))`, params: [...t.params, ...c.params] }
}

/**
 * The verification of the list search: every word of `q` (the words that count, fts.ts pgWordsAnd) passes the text check.
 * A hyphenated word is one phrase (its parts adjacent), as on SQLite; the candidate (pgCandidateTsq) only narrows the rows
 * and does not check adjacency.
 */
function pgWordsVerify(q: string): { sql: string; params: unknown[] } {
  // A word of one lexeme is already required by the candidate (a one-token phrase is the lexeme itself): the text check
  // runs only for a word of more than one lexeme (a٣a has three). The numnode test comes first, in a CASE, so the text check
  // is not evaluated for a one-lexeme word.
  return pgWordsAnd(q, (w) => {
    const inner = pgInTitleOrContent(w)
    return {
      sql: `(CASE WHEN numnode(plainto_tsquery(${PG_FTS_CONFIG}, public.fts_norm(?))) = 1 THEN TRUE ELSE ${inner.sql} END)`,
      params: [w, ...inner.params],
    }
  })
}

/** The phrase of the whole text as a tsquery (the tsvector check of a short row). */
function pgPhraseTsq(text: string): { sql: string; params: unknown[] } {
  return { sql: `phraseto_tsquery(${PG_FTS_CONFIG}, public.fts_norm(?))`, params: [text] }
}

/** The phrase branch of the list search (short rows): every word of `q` that counts is a phrase of the tsvector. */
function pgWordsPhrase(q: string): { sql: string; params: unknown[] } {
  return pgWordsAnd(q, (w) => ({ sql: `wd.fts @@ (${pgPhraseTsq(w).sql})`, params: [w] }))
}

/**
 * The match of a text search on the workspace documents: the candidate (the LATERAL `qq.q`) is the index condition, and
 * the exact check is per row: a short row (PG_PHRASE_VERIFY_CHARS) takes the tsvector phrase (`exact`), a long row takes
 * the text check (`verify`). Both branches are needed for every row, so the candidate keeps the GIN index in use.
 */
function pgMatch(exact: { sql: string; params: unknown[] }, verify: { sql: string; params: unknown[] }): { sql: string; params: unknown[] } {
  const short = `(length(coalesce(wd.title, '')) + length(coalesce(wd.content, ''))) <= ${PG_PHRASE_VERIFY_CHARS}`
  return {
    sql: `wd.fts @@ qq.q AND ((${short} AND (${exact.sql})) OR (NOT ${short} AND ${verify.sql}))`,
    params: [...exact.params, ...verify.params],
  }
}

const PG_HEADLINE_OPTS ="'StartSel=[, StopSel=], MaxWords=15, MinWords=1, ShortWord=0, MaxFragments=1, FragmentDelimiter=...'"

/**
 * Snippet of one row: the headline of the content when the content holds a hit (a `[` mark), else of the title; NULL for
 * an empty headline. `q` is the alias of the LATERAL that holds the tsquery.
 */
function pgSnippetSql(q: string): string {
  const content = `public.fts_norm(CASE WHEN wd.content_type = 'binary' THEN '' ELSE coalesce(wd.content, '') END)`
  const hc = `ts_headline(${PG_FTS_CONFIG}, ${content}, ${q}.q, ${PG_HEADLINE_OPTS})`
  const ht = `ts_headline(${PG_FTS_CONFIG}, public.fts_norm(wd.title), ${q}.q, ${PG_HEADLINE_OPTS})`
  return `NULLIF(CASE WHEN position('[' in ${hc}) > 0 THEN ${hc} ELSE ${ht} END, '')`
}

/**
 * Runs the search: the FROM and WHERE of the matches, the rank ordering, and (for the page only) the snippet.
 * `params` are the workspaceDocsWhere binds, in the order their `?` appear in `where`.
 */
async function pgWorkspaceSearch(
  tsq: { sql: string; params: unknown[] },
  where: string,
  params: unknown[],
  page: { limit?: number; offset?: number },
  rowMatch?: { sql: string; params: unknown[] },
): Promise<Array<DbRow & { snippet: string | null }>> {
  // The match is pgMatch (the candidate in `tsq` as the index condition, the exact check per row); without one, the
  // candidate alone (every lexeme of the text).
  const matchSql = rowMatch ? rowMatch.sql : 'wd.fts @@ qq.q'
  const matchParams = rowMatch ? rowMatch.params : []
  const from = `FROM workspace_docs wd, LATERAL (SELECT ${tsq.sql} AS q) qq ${where} AND ${matchSql}`
  const bind = [...tsq.params, ...params, ...matchParams]
  let inner = `SELECT wd.id, ${pgRankSql('wd.fts', 'qq.q')} AS rank, wd.updated_at ${from}
               ORDER BY rank, wd.updated_at DESC, wd.id`
  const innerBind = [...bind]
  if (page.limit && page.limit > 0) {
    inner += ' LIMIT ?'; innerBind.push(page.limit)
    if (page.offset && page.offset > 0) { inner += ' OFFSET ?'; innerBind.push(page.offset) }
  }
  // The outer ORDER BY is required: the join to the page does not keep the order of the inner query (PostgreSQL does not
  // guarantee the output order of a join), so the page order comes from p.rank here, not from the join. wd.id is the last
  // key: two rows with the same rank and update time must not swap between pages (LIMIT/OFFSET needs a total order).
  const sql = `SELECT wd.id, wd.agent_id, wd.tenant_id, wd.doc_key, wd.title, wd.content_type, wd.type, wd.task_ref,
                      wd.size_bytes, wd.created_at, wd.updated_at, wd.last_accessed_at, ${pgSnippetSql('qq2')} AS snippet
               FROM (${inner}) p
               JOIN workspace_docs wd ON wd.id = p.id, LATERAL (SELECT ${tsq.sql} AS q) qq2
               ORDER BY p.rank, wd.updated_at DESC, wd.id`
  // the outer query binds the tsquery once more (qq2), so the tsquery parameters come again before no other binds
  return dbx.all(sql, ...innerBind, ...tsq.params) as Promise<Array<DbRow & { snippet: string | null }>>
}

export const WORKSPACE_DOC_SIZE_LIMITS: Record<string, number> = {
  text:   2 * 1024 * 1024,
  code:   4 * 1024 * 1024,
  binary: 16 * 1024 * 1024,
}

export type WorkspaceDocType = 'plan' | 'brief' | 'report' | 'notes'
export type WorkspaceContentType = 'text' | 'code' | 'binary'

export interface WorkspaceDoc {
  id: string
  agent_id: string
  tenant_id: string
  doc_key: string | null
  title: string
  content: string | null
  content_type: WorkspaceContentType
  type: WorkspaceDocType
  task_ref: string | null
  size_bytes: number
  last_accessed_at: number | null
  created_at: number
  updated_at: number
}

type DbRow = WorkspaceDoc & { content_blob: Buffer | null; embedding_blob: Buffer | null }

function rowToDoc(r: DbRow): WorkspaceDoc {
  return {
    id: r.id, agent_id: r.agent_id, tenant_id: r.tenant_id,
    doc_key: r.doc_key, title: r.title, content: r.content,
    content_type: r.content_type, type: r.type, task_ref: r.task_ref,
    size_bytes: r.size_bytes, last_accessed_at: r.last_accessed_at,
    created_at: r.created_at, updated_at: r.updated_at,
  }
}

function rowToDocMeta(r: DbRow): WorkspaceDoc {
  return {
    id: r.id, agent_id: r.agent_id, tenant_id: r.tenant_id,
    doc_key: r.doc_key, title: r.title, content: null,
    content_type: r.content_type, type: r.type, task_ref: r.task_ref,
    size_bytes: r.size_bytes, last_accessed_at: r.last_accessed_at,
    created_at: r.created_at, updated_at: r.updated_at,
  }
}

function nanoid12(): string {
  return randomBytes(9).toString('base64url').slice(0, 12)
}

// ── Vec sync helpers (no-op when vec extension not loaded) ───────────────────

let _vecSupported: boolean | null = null

async function vecEnabled(): Promise<boolean> {
  // PostgreSQL: the pgvector side table exists by migration 0007 (a server without the extension fails the migration).
  if (dbxDialect() === 'pg') return true
  if (_vecSupported !== null) return _vecSupported
  try {
    // Probe: if the virtual table exists, the extension is loaded.
    await dbx.all('SELECT 1 FROM vec_workspace_docs LIMIT 1')
    _vecSupported = true
  } catch {
    _vecSupported = false
  }
  return _vecSupported
}

// The vec index is best effort: a failing statement is swallowed. Both helpers run on the caller's transaction and
// wrap their statements in a nested one (a savepoint), so a swallowed failure rolls back its own statements only and
// never leaves the surrounding transaction in an aborted state.
async function syncVecDelete(tx: Tx, docId: string): Promise<void> {
  if (!(await vecEnabled())) return
  // PostgreSQL: nothing to do, the side row goes with its document (ON DELETE CASCADE, migration 0007). Removing it
  // here first locked the embedding before the document, while every writer locks the document first: a delete and a
  // concurrent save or patch with an embedding deadlocked, and one of them failed.
  if (dbxDialect() === 'pg') return
  try {
    await tx.tx(async (t) => { await t.run('DELETE FROM vec_workspace_docs WHERE doc_id = ?', docId) })
  } catch { /* no-op */ }
}

async function syncVecUpsert(tx: Tx, docId: string, agentId: string, tenantId: string, embeddingBlob: Buffer): Promise<void> {
  if (!(await vecEnabled())) return
  if (dbxDialect() === 'pg') {
    // PostgreSQL: one embedding per document; a re-embed replaces the value. A wrong-length or non-finite blob is refused
    // by blobToVectorLiteral inside this try and swallowed, like the SQLite path (the document is saved without it).
    try {
      const literal = blobToVectorLiteral(embeddingBlob)
      await tx.tx(async (t) => {
        await t.run(
          'INSERT INTO workspace_doc_embeddings (doc_id, embedding) VALUES (?, ?::vector) ON CONFLICT (doc_id) DO UPDATE SET embedding = EXCLUDED.embedding',
          docId,
          literal,
        )
      })
    } catch (err) {
      logger.warn({ err, docId }, 'workspace document embedding not stored on PostgreSQL: the document is saved without it')
    }
    return
  }
  try {
    await tx.tx(async (t) => {
      await t.run('DELETE FROM vec_workspace_docs WHERE doc_id = ?', docId)
      await t.run('INSERT OR IGNORE INTO vec_workspace_docs(doc_id, agent_id, tenant_id, embedding) VALUES(?, ?, ?, ?)', docId, agentId, tenantId, embeddingBlob)
    })
  } catch { /* no-op */ }
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

export interface SaveWorkspaceDocInput {
  agent_id: string
  tenant_id: string
  doc_key?: string | null
  title: string
  content?: string | null
  content_blob?: Buffer | null
  content_type: WorkspaceContentType
  type: WorkspaceDocType
  task_ref?: string | null
  embedding_blob?: Buffer | null
}

export async function saveWorkspaceDoc(input: SaveWorkspaceDocInput): Promise<WorkspaceDoc> {
  const now = Math.floor(Date.now() / 1000)
  const content = input.content ?? null
  const contentBlob = input.content_blob ?? null
  const sizeBytes = content
    ? Buffer.byteLength(content, 'utf8')
    : (contentBlob ? contentBlob.byteLength : 0)

  // The embedding arrives precomputed (input.embedding_blob), so nothing slow runs inside the transaction. The
  // lookup, the write and the vec sync are one unit. What keeps a concurrent save of the same (agent_id, doc_key) from
  // interleaving between the existence check and the UPDATE/INSERT is, on SQLite, the facade's transaction lock. On
  // PostgreSQL (one connection per transaction, READ COMMITTED, no global lock) it is a transaction-scoped advisory lock
  // on (agent_id, doc_key), taken first: a row lock cannot do it, because the row may not exist yet. Without it two
  // creates of a new key both found nothing and the second hit the unique index, and two updates were last-writer-wins
  // on the whole row. A save without a doc_key is always a new row and takes no lock.
  const lock = input.doc_key ? advisoryLockKeyed('workspace-doc:', advisoryKeyOf(input.agent_id, input.doc_key)) : null
  return dbx.tx(async (tx) => {
    if (lock) await tx.run(lock.sql, ...lock.params)
    if (input.doc_key) {
      // UPSERT: check if (agent_id, doc_key) already exists. The row is locked as it is read: a delete or the expiry sweep
      // does not take the advisory lock, and if one of them holds the row, this read waits and then finds nothing, so the
      // save inserts. An unlocked read would see the row, and the UPDATE after the delete would change nothing.
      const existing = await tx.get<{ id: string }>(`SELECT id FROM workspace_docs WHERE agent_id = ? AND doc_key = ? ${forUpdate()}`, input.agent_id, input.doc_key)

      if (existing) {
        await tx.run(`
          UPDATE workspace_docs
          SET title = ?, content = ?, content_blob = ?, content_type = ?, type = ?,
              task_ref = ?, size_bytes = ?, embedding_blob = ?, updated_at = ?
          WHERE id = ?
        `, input.title, content, contentBlob, input.content_type, input.type,
          input.task_ref ?? null, sizeBytes, input.embedding_blob ?? null, now,
          existing.id
        )
        const row = (await tx.get('SELECT * FROM workspace_docs WHERE id = ?', existing.id)) as DbRow
        if (input.embedding_blob && input.content_type !== 'binary') {
          await syncVecUpsert(tx, existing.id, input.agent_id, input.tenant_id, input.embedding_blob)
        }
        return rowToDoc(row)
      }
    }

    // INSERT new
    const id = nanoid12()
    await tx.run(`
      INSERT INTO workspace_docs
        (id, agent_id, tenant_id, doc_key, title, content, content_blob, content_type,
         type, task_ref, size_bytes, embedding_blob, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, id, input.agent_id, input.tenant_id, input.doc_key ?? null,
      input.title, content, contentBlob, input.content_type,
      input.type, input.task_ref ?? null, sizeBytes,
      input.embedding_blob ?? null, now, now
    )
    const row = (await tx.get('SELECT * FROM workspace_docs WHERE id = ?', id)) as DbRow
    if (input.embedding_blob && input.content_type !== 'binary') {
      await syncVecUpsert(tx, id, input.agent_id, input.tenant_id, input.embedding_blob)
    }
    return rowToDoc(row)
  })
}

// Lightweight auth-gate check: returns id/agent_id/tenant_id/content_type/title
// without touching last_accessed_at.  Use this before any ownership/tenant gate.
export async function peekWorkspaceDoc(id: string): Promise<Pick<WorkspaceDoc, 'id' | 'agent_id' | 'tenant_id' | 'content_type' | 'title'> | null> {
  const row = await dbx.get<Pick<WorkspaceDoc, 'id' | 'agent_id' | 'tenant_id' | 'content_type' | 'title'>>('SELECT id, agent_id, tenant_id, content_type, title FROM workspace_docs WHERE id = ?', id)
  return row ?? null
}

// Freshness probe for callers (context-guard) that only need "when was this
// (agent_id, doc_key) doc last written", polled on a tight interval -- must
// NOT touch last_accessed_at (that's a read-access signal, not a write one).
export async function getWorkspaceDocUpdatedAtMs(agentId: string, docKey: string): Promise<number | null> {
  const row = await dbx.get<{ updated_at: number }>('SELECT updated_at FROM workspace_docs WHERE agent_id = ? AND doc_key = ?', agentId, docKey)
  return row ? row.updated_at * 1000 : null
}

export async function getWorkspaceDoc(id: string): Promise<WorkspaceDoc | null> {
  const row = await dbx.get<DbRow>('SELECT * FROM workspace_docs WHERE id = ?', id)
  if (!row) return null
  const now = Math.floor(Date.now() / 1000)
  await dbx.run('UPDATE workspace_docs SET last_accessed_at = ? WHERE id = ?', now, id)
  return rowToDoc(row)
}

export async function getWorkspaceDocBlob(id: string): Promise<Buffer | null> {
  const row = await dbx.get<{ content_blob: Buffer | null }>('SELECT content_blob FROM workspace_docs WHERE id = ?', id)
  return row?.content_blob ?? null
}

// Escape FTS5 special characters to prevent query-syntax errors on user
// input. Wraps the term in double quotes so it is treated as a phrase, not
// as FTS5 operators -- mirrors db/artifacts.ts's ftsEscape.

export interface WorkspaceDocSearchResult {
  id: string
  title: string
  agent_id: string
  tenant_id: string
  type: WorkspaceDocType
  task_ref: string | null
  doc_key: string | null
  created_at: number
  updated_at: number
  /** Match-highlighted excerpt of the best-matching column; null when that column is empty (FTS5 snippet() gives NULL). */
  snippet: string | null
}

/**
 * Full-text search over workspace_docs (title + content), joined back from
 * the workspace_docs_fts external-content index (migration 0040).
 *
 * Tenant isolation is the critical property here -- this exists specifically
 * to bring workspace_docs into memory search, and the explicit
 * requirement is: search is TENANT-scoped, and NO row may cross a
 * tenant boundary, ever. `tenantId` mirrors the GET /api/memories?q
 * `recallTenantId` semantics exactly: `undefined` means "no tenant filter"
 * (admin, no ?tenant= param -- sees every tenant), a string value means
 * "this tenant only" (SQL-level WHERE, not a post-filter). Callers MUST
 * pass `undefined` only for an already-verified admin caller -- see
 * GET /api/memories in web/routes/memories.ts for the one call site.
 */
export async function searchWorkspaceDocs(
  q: string,
  opts: { agentId?: string; tenantId?: string; limit: number },
): Promise<WorkspaceDocSearchResult[]> {
  const { where, params } = workspaceDocsWhere({ agentId: opts.agentId, tenantId: opts.tenantId }, 'wd.')
  if (dbxDialect() === 'pg') {
    const cand = pgCandidateTsq(q)
    if (!cand) return []
    // the phrase is checked in the title and in the content, each on its own (a phrase never runs from one into the other);
    // a binary content is no text
    const phr = pgPhraseTsq(q)
    const match = pgMatch({ sql: `wd.fts @@ (${phr.sql})`, params: phr.params }, pgInTitleOrContent(q))
    return (await pgWorkspaceSearch(cand, where, params, { limit: opts.limit }, match)) as unknown as WorkspaceDocSearchResult[]
  }
  return dbx.all<WorkspaceDocSearchResult>(`
    SELECT wd.id, wd.title, wd.agent_id, wd.tenant_id, wd.type,
           wd.task_ref, wd.doc_key, wd.created_at, wd.updated_at,
           snippet(workspace_docs_fts, -1, '[', ']', '...', 15) AS snippet
    ${ftsFrom(where)}
    ORDER BY rank
    LIMIT ?
  `, ...params, ftsEscape(q), opts.limit)
}

// The one place that joins the FTS index to workspace_docs (alias wd): `where` is a workspaceDocsWhere(.., 'wd.')
// clause; the MATCH expression is the last bind parameter.
function ftsFrom(where: string): string {
  return `FROM workspace_docs_fts JOIN workspace_docs wd ON wd.rowid = workspace_docs_fts.rowid ${where} AND ${FTS_MATCH.workspace}`
}

/**
 * ANN vector search over vec_workspace_docs. Mirrors searchArtifactsByVector
 * (src/db/vector.ts) -- no recency decay, no rerank, those are out of scope
 * here. Candidates are over-fetched (limit*2) so hybridSearchDocs' RRF fusion
 * has enough overlap with FTS results to be meaningful.
 *
 * Same tenant-isolation contract as searchWorkspaceDocs: the ANN hit set is
 * joined back to workspace_docs with the SAME SQL-level tenant/agent WHERE
 * clause, so a vec0 hit can never surface a row outside the caller's scope.
 */
/**
 * The vector hits of a query embedding on PostgreSQL (phase 3, step 6b, c5): the tenant, the agent and the binary guard
 * are applied in SQL before the distance order, so a hit never crosses a tenant boundary and a binary document has no
 * vector hit. `<->` is the L2 distance; ties fall to the smaller id. Exported so the cells need no embedder.
 */
export async function pgVectorDocs(
  queryEmbedding: number[],
  opts: { agentId?: string; tenantId?: string; limit: number },
): Promise<WorkspaceDocSearchResult[]> {
  try {
    const literal = blobToVectorLiteral(floatsToBlob(queryEmbedding))
    const conds: string[] = ["d.content_type <> 'binary'"]
    const params: unknown[] = [literal]
    if (opts.tenantId !== undefined) { conds.push('d.tenant_id = ?'); params.push(opts.tenantId) }
    if (opts.agentId) { conds.push('d.agent_id = ?'); params.push(opts.agentId) }
    params.push(opts.limit * 2)
    const rows = (await dbx.all(`
      SELECT d.id, d.title, d.agent_id, d.tenant_id, d.type, d.task_ref, d.doc_key,
             d.created_at, d.updated_at, d.content, e.embedding <-> ?::vector AS distance
      FROM workspace_doc_embeddings e
      JOIN workspace_docs d ON d.id = e.doc_id
      WHERE ${conds.join(' AND ')}
      ORDER BY distance, d.id
      LIMIT ?
    `, ...params)) as (WorkspaceDocSearchResult & { content: string | null; distance: number })[]
    return rows
      .map(({ content, distance: _distance, ...r }) => ({ ...r, snippet: content ? content.slice(0, 200) : '' }))
      .slice(0, opts.limit)
  } catch (err) {
    logger.debug({ err }, 'pgVectorDocs: pgvector query failed')
    return []
  }
}

export async function vectorSearchDocs(
  q: string,
  opts: { agentId?: string; tenantId?: string; limit: number },
): Promise<WorkspaceDocSearchResult[]> {
  if (!(await vecEnabled())) return []
  const queryEmbedding = await generateEmbedding(q).catch(() => null)
  if (!queryEmbedding) return []
  if (dbxDialect() === 'pg') return pgVectorDocs(queryEmbedding, opts)

  try {
    const queryBlob = floatsToBlob(queryEmbedding)
    const annRows = (await dbx.all(`
      SELECT doc_id, distance
      FROM vec_workspace_docs
      WHERE embedding MATCH ?
        AND k = ?
      ORDER BY distance
    `, queryBlob, BigInt(opts.limit * 2))) as { doc_id: string; distance: number }[]

    if (annRows.length === 0) return []

    const conditions: string[] = []
    const ids = annRows.map(r => r.doc_id)
    const params: unknown[] = [...ids]
    if (opts.tenantId !== undefined) { conditions.push('tenant_id = ?'); params.push(opts.tenantId) }
    if (opts.agentId) { conditions.push('agent_id = ?'); params.push(opts.agentId) }
    const where = conditions.length ? `AND ${conditions.join(' AND ')}` : ''
    const placeholders = ids.map(() => '?').join(',')

    const rows = (await dbx.all(`
      SELECT id, title, agent_id, tenant_id, type, task_ref, doc_key,
             created_at, updated_at, content
      FROM workspace_docs
      WHERE id IN (${placeholders}) ${where}
    `, ...params)) as (WorkspaceDocSearchResult & { content: string | null })[]

    const distMap = new Map(annRows.map(r => [r.doc_id, r.distance]))
    return rows
      .map(({ content, ...r }) => ({
        ...r,
        // Plain-text excerpt (no FTS match highlighting available here) so
        // vector-only hits still render something in the UI.
        snippet: content ? content.slice(0, 200) : '',
        score: 1 / (1 + (distMap.get(r.id) ?? Infinity)),
      }))
      .sort((a, b) => b.score - a.score)
      .map(({ score: _score, ...r }) => r)
  } catch (err) {
    logger.debug({ err }, 'vectorSearchDocs: ANN query failed')
    return []
  }
}

/**
 * Hybrid (FTS + vector) search over workspace_docs, fused with Reciprocal
 * Rank Fusion (k=60) -- same constant as memories' hybridSearch. NO graph
 * traversal and NO cross-encoder rerank: both explicitly out of scope for
 * this feature (see card description). Falls back to pure FTS ranking when
 * Ollama/sqlite-vec is unavailable (RRF over a single non-empty list
 * preserves that list's original order).
 */
export async function hybridSearchDocs(
  q: string,
  opts: { agentId?: string; tenantId?: string; limit: number },
): Promise<WorkspaceDocSearchResult[]> {
  const RRF_K = 60
  const overfetch = { ...opts, limit: opts.limit * 2 }

  const ftsResults = await searchWorkspaceDocs(q, overfetch)
  const vecResults = await vectorSearchDocs(q, overfetch)

  const scores = new Map<string, number>()
  const byId = new Map<string, WorkspaceDocSearchResult>()

  ftsResults.forEach((d, rank) => {
    scores.set(d.id, (scores.get(d.id) || 0) + 1 / (RRF_K + rank + 1))
    byId.set(d.id, d)
  })
  vecResults.forEach((d, rank) => {
    scores.set(d.id, (scores.get(d.id) || 0) + 1 / (RRF_K + rank + 1))
    // Prefer the FTS entry when both lists hit the same doc -- it carries a
    // real match-highlighted snippet instead of a plain-text excerpt.
    if (!byId.has(d.id)) byId.set(d.id, d)
  })

  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, opts.limit)
    .map(([id]) => byId.get(id)!)
}

export interface ListWorkspaceDocsFilter {
  agentId?: string
  tenantId?: string | null
  type?: WorkspaceDocType
  contentType?: WorkspaceContentType
  taskRef?: string
  docKey?: string
  docKeyPrefix?: string
  limit?: number
  offset?: number
  metaOnly?: boolean
}

function workspaceDocsWhere(filter: ListWorkspaceDocsFilter, alias = ""): { where: string; params: unknown[] } {
  const a = alias
  let where = 'WHERE 1=1'
  const params: unknown[] = []
  if (filter.agentId) { where += ` AND ${a}agent_id = ?`; params.push(filter.agentId) }
  if (filter.tenantId !== null && filter.tenantId !== undefined) {
    where += ` AND ${a}tenant_id = ?`; params.push(filter.tenantId)
  }
  if (filter.type) { where += ` AND ${a}type = ?`; params.push(filter.type) }
  if (filter.contentType) { where += ` AND ${a}content_type = ?`; params.push(filter.contentType) }
  if (filter.taskRef) { where += ` AND ${a}task_ref = ?`; params.push(filter.taskRef) }
  if (filter.docKey) { where += ` AND ${a}doc_key = ?`; params.push(filter.docKey) }
  else if (filter.docKeyPrefix) { where += ` AND ${likeNoCase(`${a}doc_key`, '?')}`; params.push(likePrefix(filter.docKeyPrefix)) }
  return { where, params }
}


export interface WorkspaceDocSearchHit extends WorkspaceDoc {
  /**
   * The matching excerpt of the column that matched best (the title for a title-only hit), the hit words between
   * [ and ]. SQLite gives NULL when that column is empty, so a consumer must cope with null.
   */
  snippet: string | null
}

/**
 * Content search for the Workspace Docs list: full-text over title and content (workspace_docs_fts), every word
 * of `q` required, best match first, combined with the same filters the list takes and paged the same way.
 * `filter.tenantId` is applied in SQL like everywhere else, so a tenant's search never sees another tenant's
 * documents; `undefined`/`null` means no tenant filter and is for an already verified admin caller only.
 * Rows carry metadata and a snippet, never the body. Binary documents have no text and so no hits.
 */
export async function searchWorkspaceDocsPage(q: string, filter: ListWorkspaceDocsFilter): Promise<{ items: WorkspaceDocSearchHit[]; total: number }> {
  if (dbxDialect() === 'pg') {
    const t = pgCandidateTsq(q)
    if (!t) return { items: [], total: 0 }
    const m = pgMatch(pgWordsPhrase(q), pgWordsVerify(q))
    const { where, params } = workspaceDocsWhere(filter, 'wd.')
    const total = Number(((await dbx.get(
      `SELECT COUNT(*) AS n FROM workspace_docs wd, LATERAL (SELECT ${t.sql} AS q) qq ${where} AND ${m.sql}`,
      ...t.params, ...params, ...m.params,
    )) as { n: number } | undefined)?.n ?? 0)
    const rows = await pgWorkspaceSearch(t, where, params, { limit: filter.limit, offset: filter.offset }, m)
    return { items: rows.map((r) => ({ ...rowToDocMeta(r), snippet: r.snippet })), total }
  }
  const match = ftsAllTerms(q)
  if (!match) return { items: [], total: 0 }
  const { where, params } = workspaceDocsWhere(filter, 'wd.')
  const from = ftsFrom(where)
  const total = ((await dbx.get(`SELECT COUNT(*) AS n ${from}`, ...params, match)) as { n: number }).n
  let sql = `SELECT wd.id, wd.agent_id, wd.tenant_id, wd.doc_key, wd.title, wd.content_type, wd.type, wd.task_ref,
                    wd.size_bytes, wd.created_at, wd.updated_at, wd.last_accessed_at,
                    snippet(workspace_docs_fts, -1, '[', ']', '...', 15) AS snippet
             ${from} ORDER BY rank, wd.updated_at DESC`
  const pageParams: unknown[] = [...params, match]
  if (filter.limit && filter.limit > 0) {
    sql += ' LIMIT ?'; pageParams.push(filter.limit)
    if (filter.offset && filter.offset > 0) { sql += ' OFFSET ?'; pageParams.push(filter.offset) }
  }
  const rows = (await dbx.all(sql, ...pageParams)) as (DbRow & { snippet: string | null })[]
  return { items: rows.map(r => ({ ...rowToDocMeta(r), snippet: r.snippet })), total }
}

export async function listWorkspaceDocs(filter: ListWorkspaceDocsFilter): Promise<WorkspaceDoc[]> {
  const select = filter.metaOnly
    ? 'SELECT id, agent_id, tenant_id, doc_key, title, content_type, type, task_ref, size_bytes, created_at, updated_at, last_accessed_at'
    : 'SELECT *'
  const { where, params } = workspaceDocsWhere(filter)
  let sql = `${select} FROM workspace_docs ${where} ORDER BY updated_at DESC`
  if (filter.limit && filter.limit > 0) {
    sql += ' LIMIT ?'; params.push(filter.limit)
    if (filter.offset && filter.offset > 0) { sql += ' OFFSET ?'; params.push(filter.offset) }
  }
  const rows = await dbx.all<DbRow>(sql, ...params)
  return rows.map(r => filter.metaOnly ? rowToDocMeta(r) : rowToDoc(r))
}

export async function countWorkspaceDocs(filter: ListWorkspaceDocsFilter): Promise<number> {
  const { where, params } = workspaceDocsWhere(filter)
  const row = (await dbx.get(`SELECT COUNT(*) AS n FROM workspace_docs ${where}`, ...params)) as { n: number }
  return row.n
}

export interface PatchWorkspaceDocInput {
  title?: string
  content?: string | null
  content_blob?: Buffer | null
  type?: WorkspaceDocType
  task_ref?: string | null
  embedding_blob?: Buffer | null
}

export async function patchWorkspaceDoc(id: string, patch: PatchWorkspaceDocInput): Promise<WorkspaceDoc | null> {
  // Read-modify-write: the merge below depends on the row as read, so the read and the UPDATE share one transaction.
  // SQLite: the facade's transaction lock makes that enough. PostgreSQL (READ COMMITTED, one connection per transaction,
  // no global lock): the FIRST read takes the row lock, so a concurrent patch waits here and merges onto the committed
  // result instead of writing a stale merge over it (a full-column UPDATE would drop the other patch's fields).
  return dbx.tx(async (tx) => {
    const existing = await tx.get<DbRow>(`SELECT * FROM workspace_docs WHERE id = ? ${forUpdate()}`, id)
    if (!existing) return null

    const now = Math.floor(Date.now() / 1000)
    const newContent = 'content' in patch ? patch.content ?? null : existing.content
    const newBlob = 'content_blob' in patch ? patch.content_blob ?? null : existing.content_blob
    const sizeBytes = newContent
      ? Buffer.byteLength(newContent, 'utf8')
      : (newBlob ? newBlob.byteLength : 0)

    await tx.run(`
      UPDATE workspace_docs
      SET title = ?, content = ?, content_blob = ?, type = ?, task_ref = ?,
          size_bytes = ?, embedding_blob = ?, updated_at = ?
      WHERE id = ?
    `, patch.title ?? existing.title,
      newContent, newBlob,
      patch.type ?? existing.type,
      'task_ref' in patch ? patch.task_ref ?? null : existing.task_ref,
      sizeBytes,
      patch.embedding_blob ?? existing.embedding_blob,
      now, id
    )

    if (patch.embedding_blob && existing.content_type !== 'binary') {
      await syncVecUpsert(tx, id, existing.agent_id, existing.tenant_id, patch.embedding_blob)
    }
    const row = (await tx.get('SELECT * FROM workspace_docs WHERE id = ?', id)) as DbRow
    return rowToDoc(row)
  })
}

/**
 * The vector side of one document write, on its own transaction. Exported for the PostgreSQL cells
 * (src/__tests__/pg/workspace-vec.pg.test.ts), which write the side row without an embedder. No production caller yet;
 * the batched backfill is the intended one.
 */
export async function setWorkspaceDocEmbedding(docId: string, agentId: string, tenantId: string, embeddingBlob: Buffer): Promise<void> {
  await dbx.tx(async (tx) => { await syncVecUpsert(tx, docId, agentId, tenantId, embeddingBlob) })
}

/**
 * Generate and store a title+content embedding for a workspace doc in
 * vec_workspace_docs. No-op when Ollama is unavailable, the sqlite-vec
 * extension is not loaded, the doc no longer exists, or content_type is
 * 'binary' (mirrors storeArtifactEmbedding's Ollama-free graceful path).
 */
export async function storeWorkspaceDocEmbedding(
  id: string,
  agentId: string,
  tenantId: string,
  text: string,
): Promise<void> {
  if (!text.trim()) return

  // The embedding call (HTTP to Ollama) runs before the transaction opens, never inside it.
  const embedding = await generateEmbedding(text).catch(() => null)
  if (!embedding) return

  const blob = floatsToBlob(embedding)
  await dbx.tx(async (tx) => {
    const existing = await tx.get<{ content_type: WorkspaceContentType }>('SELECT content_type FROM workspace_docs WHERE id = ?', id)
    if (!existing || existing.content_type === 'binary') return
    await tx.run('UPDATE workspace_docs SET embedding_blob = ? WHERE id = ?', blob, id)
    await syncVecUpsert(tx, id, agentId, tenantId, blob)
  })
}

/**
 * Backfill embeddings for workspace docs saved before this feature existed
 * (or before Ollama was available). Mirrors backfillEmbeddings() in
 * src/db/vector.ts: targets rows with no embedding yet, skips binary
 * content, and sleeps 100ms between rows so as not to overwhelm Ollama.
 */
export async function backfillWorkspaceDocs(): Promise<number> {
  const rows = (await dbx.all(`
    SELECT id, agent_id, tenant_id, title, content FROM workspace_docs
    WHERE embedding_blob IS NULL AND content_type != 'binary' AND content IS NOT NULL
  `)) as { id: string; agent_id: string; tenant_id: string; title: string; content: string }[]

  let count = 0
  for (const row of rows) {
    const embedding = await generateEmbedding(`${row.title} ${row.content}`).catch(() => null)
    if (embedding) {
      const blob = floatsToBlob(embedding)
      await dbx.tx(async (tx) => {
        await tx.run('UPDATE workspace_docs SET embedding_blob = ? WHERE id = ?', blob, row.id)
        await syncVecUpsert(tx, row.id, row.agent_id, row.tenant_id, blob)
      })
      count++
    }
    // Small delay to not overwhelm Ollama
    await new Promise(r => setTimeout(r, 100))
  }
  return count
}

export async function deleteWorkspaceDoc(id: string): Promise<boolean> {
  return dbx.tx(async (tx) => {
    await syncVecDelete(tx, id)
    const res = await tx.run('DELETE FROM workspace_docs WHERE id = ?', id)
    return res.changes > 0
  })
}

// ── TTL sweeper ──────────────────────────────────────────────────────────────
// Deletes docs where:
//   - task_ref IS NULL or the kanban card is 'done'
//   - content_type != 'binary' (binary has separate longer-lived policy)
//   - updated_at older than ttlDays
// Returns count of deleted rows.

export async function sweepExpiredWorkspaceDocs(ttlDays: number): Promise<number> {
  const ttlSeconds = ttlDays * 86400
  const now = Math.floor(Date.now() / 1000)

  // PostgreSQL: one statement, with the conditions on the deleted table itself. There is no global transaction lock
  // here (READ COMMITTED), so ids collected first can be stale by the time they are deleted: a document saved in between
  // was deleted anyway, or kept without its embedding. A single DELETE waits for a row that a save holds and then
  // evaluates the conditions again on the committed version. The embedding goes with its row (ON DELETE CASCADE,
  // migration 0007), so it is removed for exactly the deleted documents.
  if (dbxDialect() === 'pg') {
    const res = await dbx.run(`
      DELETE FROM workspace_docs
      WHERE content_type != 'binary'
        AND (? - updated_at) > ?
        AND (task_ref IS NULL
             OR EXISTS (SELECT 1 FROM kanban_cards kc WHERE kc.id = workspace_docs.task_ref AND kc.status = 'done'))
    `, now, ttlSeconds)
    return res.changes
  }

  // SQLite: the facade's transaction lock keeps writers out. The id collection and the deletes share one transaction,
  // so the vec index (no foreign key there) is cleaned for exactly the rows the DELETE removes.
  return dbx.tx(async (tx) => {
    // Collect IDs to delete first (so we can clean vec index).
    const toDelete = await tx.all<{ id: string }>(`
      SELECT wd.id FROM workspace_docs wd
      LEFT JOIN kanban_cards kc ON kc.id = wd.task_ref
      WHERE
        (wd.task_ref IS NULL OR kc.status = 'done')
        AND (? - wd.updated_at) > ?
        AND wd.content_type != 'binary'
    `, now, ttlSeconds)

    if (!toDelete.length) return 0

    for (const { id } of toDelete) await syncVecDelete(tx, id)
    await tx.run(`
      DELETE FROM workspace_docs
      WHERE id IN (
        SELECT wd.id FROM workspace_docs wd
        LEFT JOIN kanban_cards kc ON kc.id = wd.task_ref
        WHERE
          (wd.task_ref IS NULL OR kc.status = 'done')
          AND (? - wd.updated_at) > ?
          AND wd.content_type != 'binary'
      )
    `, now, ttlSeconds)
    return toDelete.length
  })
}
