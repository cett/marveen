import { dbx, dbxDialect } from './facade.js'
import { likeNoCase } from './dialect.js'
import { likeContains } from './like.js'
import { runAs } from './context.js'
import { blobToVectorLiteral, floatsToBlob, generateEmbedding } from './vector.js'
import { logger } from '../logger.js'
import { ftsEscape, FTS_MATCH, PG_FTS_CONFIG, PG_PHRASE_VERIFY_CHARS, pgCandidateTsq, pgPhraseIn } from './fts.js'

// At this row count the HNSW graph may benefit from a periodic re-index.
const VEC_REBUILD_THRESHOLD = 10_000

export type ArtifactKind = 'html' | 'markdown' | 'json' | 'text' | 'binary'

export interface ArtifactRow {
  id: string
  agent_id: string
  tenant_id: string
  title: string
  kind: ArtifactKind
  mime: string
  content: Buffer
  meta: string
  source: string | null
  cloud_url: string | null
  created_at: number
  updated_at: number
}

export interface ArtifactSummary {
  id: string
  agent_id: string
  tenant_id: string
  title: string
  kind: ArtifactKind
  mime: string
  meta: string
  source: string | null
  cloud_url: string | null
  created_at: number
  updated_at: number
}

export const ARTIFACT_KINDS: ReadonlySet<ArtifactKind> = new Set(['html', 'markdown', 'json', 'text', 'binary'])

export interface CreateArtifactParams {
  agent_id: string
  tenant_id?: string
  title: string
  kind: ArtifactKind
  mime?: string
  content: Buffer
  meta?: Record<string, unknown>
  source?: string
  cloud_url?: string
  /** The MCP slug (UUID) of a cloud artifact; stored as meta.slug, the key an edit or a re-publish is matched by. */
  cloud_slug?: string
}

const DEFAULT_MIME: Record<ArtifactKind, string> = {
  html:     'text/html; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  json:     'application/json; charset=utf-8',
  text:     'text/plain; charset=utf-8',
  binary:   'application/octet-stream',
}

/**
 * The write was refused because the cloud URL (or the slug) belongs to an artifact this write may not replace: a row that is
 * not cloud-synced, or a second row that already has the URL. The route answers 409 for it.
 */
export class ArtifactConflictError extends Error {
  constructor(hint: string) {
    super(hint)
    this.name = 'ArtifactConflictError'
  }
}

/** A cloud artifact's slug (its MCP id, a UUID) is kept in meta.slug; this is the format a slug must have. */
export const CLOUD_SLUG_PATTERN = /^[A-Za-z0-9-]{8,64}$/

interface CloudArtifactRow {
  id: string
  agent_id: string
  tenant_id: string
  source: string | null
  cloud_url: string | null
  meta: string
}

function parseMeta(meta: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(meta)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function withSlug(meta: Record<string, unknown> | undefined, cloudSlug: string | undefined): Record<string, unknown> {
  // The client's own meta.slug is never trusted: the slug that keys a cloud artifact comes only from the validated cloud_slug.
  const { slug: _clientSlug, ...rest } = meta ?? {}
  return cloudSlug ? { ...rest, slug: cloudSlug } : rest
}

/**
 * The meta of a replaced cloud row: the stored meta, overlaid with the incoming one. The `backfill` marker says "this page
 * was written by the backfill, a newer live write has not replaced it yet" (the backfill loader replaces only such rows).
 * It therefore survives only when the incoming write is itself a backfill write (a truthy `backfill`); any other write
 * (a hook publish, an edit) makes the page newer than the reading, so the marker is dropped here, on the server, where
 * every writer passes, and not left to each client to remember.
 */
function mergeCloudMeta(stored: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...stored, ...incoming }
  if (!incoming.backfill) delete merged.backfill
  return merged
}

/**
 * The row a cloud artifact is matched to, in this order: the row whose meta.slug is the slug; the row whose cloud_url holds the
 * slug UUID (the older /code/artifact/<UUID> URL form of the same artifact); the row with this cloud_url. The two URL forms of
 * one MCP artifact can both point at it, so the cloud_url alone does not identify an artifact.
 */
export async function findCloudArtifact(tenantId: string, cloudUrl: string, cloudSlug?: string): Promise<CloudArtifactRow | undefined> {
  const cols = 'SELECT id, agent_id, tenant_id, source, cloud_url, meta FROM artifacts'
  if (cloudSlug) {
    if (!CLOUD_SLUG_PATTERN.test(cloudSlug)) throw new Error('cloud_slug has an invalid format')
    // The LIKE only narrows the candidates (ASCII-case-blind on both engines, so a superset of the exact match); the exact checks decide.
    const candidates = await dbx.all<CloudArtifactRow>(`${cols} WHERE tenant_id = ? AND ${likeNoCase('meta', '?')}`, tenantId, likeContains(`"slug":"${cloudSlug}"`))
    const bySlug = candidates.find(r => parseMeta(r.meta).slug === cloudSlug)
    if (bySlug) return bySlug
    // The older URL form ends in the slug. An exact suffix, not a substring: another URL that only contains the slug is not this artifact.
    const oldForm = `/code/artifact/${cloudSlug}`
    const oldRows = await dbx.all<CloudArtifactRow>(`${cols} WHERE tenant_id = ? AND ${likeNoCase('cloud_url', '?')}`, tenantId, likeContains(oldForm))
    const byUrl = oldRows.find(r => r.cloud_url !== null && r.cloud_url.endsWith(oldForm))
    if (byUrl) return byUrl
  }
  return dbx.get<CloudArtifactRow>(`${cols} WHERE tenant_id = ? AND cloud_url = ?`, tenantId, cloudUrl)
}

export async function createArtifact(params: CreateArtifactParams): Promise<{ id: string; updated: boolean }> {
  const mime = params.mime ?? DEFAULT_MIME[params.kind]
  const tenantId = params.tenant_id ?? 'default'

  if (params.cloud_url) {
    // A cloud artifact is matched by its slug, then by its URL (findCloudArtifact), and only a cloud-synced row is replaced:
    // a row that is not cloud-sourced, or a second row that already holds the URL, is a 409, not an overwrite.
    // The find and the write are two awaits, not one step. Two concurrent calls for the same artifact end in one row
    // (the unique cloud_url protects it), but `updated` can report false for both when neither saw the other's insert.
    // Accepted: the flag is advisory.
    const existing = await findCloudArtifact(tenantId, params.cloud_url, params.cloud_slug)
    let id: string
    let updated: boolean
    let embedMeta: string
    if (existing) {
      if (existing.source !== 'cloud:artifact') {
        throw new ArtifactConflictError('That cloud artifact is not cloud-synced, so it cannot be replaced')
      }
      // Only the same agent in the same tenant may replace its row. Anything else gets the same answer as a URL taken by another row.
      if (existing.tenant_id !== tenantId || existing.agent_id !== params.agent_id) {
        throw new ArtifactConflictError('That cloud URL is already used by another artifact')
      }
      const clash = await dbx.get<{ id: string }>('SELECT id FROM artifacts WHERE cloud_url = ? AND id <> ?', params.cloud_url, existing.id)
      if (clash) throw new ArtifactConflictError('Another artifact already has this cloud URL')
      embedMeta = JSON.stringify(mergeCloudMeta(parseMeta(existing.meta), withSlug(params.meta, params.cloud_slug)))
      await dbx.run(`
        UPDATE artifacts SET content = ?, title = ?, cloud_url = ?, meta = ?, updated_at = ?
        WHERE id = ?
      `, params.content, params.title, params.cloud_url, embedMeta, Math.floor(Date.now() / 1000), existing.id)
      id = existing.id
      updated = true
    } else {
      embedMeta = JSON.stringify(withSlug(params.meta, params.cloud_slug))
      // The unique cloud_url guards a concurrent insert: the conflict updates only a cloud-synced row. No row back means
      // the URL is taken by a row that is not cloud-synced.
      const row = await dbx.get<{ id: string }>(`
        INSERT INTO artifacts (agent_id, tenant_id, title, kind, mime, content, meta, source, cloud_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cloud_url) DO UPDATE SET
          content    = excluded.content,
          title      = excluded.title,
          updated_at = unixepoch()
        WHERE artifacts.source = 'cloud:artifact'
          AND artifacts.tenant_id = excluded.tenant_id
          AND artifacts.agent_id = excluded.agent_id
        RETURNING id
      `, params.agent_id, tenantId, params.title, params.kind, mime, params.content, embedMeta,
        params.source ?? 'cloud:artifact', params.cloud_url)
      if (!row) throw new ArtifactConflictError('That cloud URL belongs to an artifact that is not cloud-synced')
      id = row.id
      updated = false
    }
    storeArtifactEmbedding(id, params.title, embedMeta).catch(() => { /* non-critical */ })
    return { id, updated }
  }

  const meta = JSON.stringify(withSlug(params.meta, undefined))

  // Standard insert path (no cloud_url)
  const row = (await dbx.get(`
    INSERT INTO artifacts (agent_id, tenant_id, title, kind, mime, content, meta, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `, params.agent_id, tenantId, params.title, params.kind, mime, params.content, meta, params.source ?? null)) as { id: string }
  // Fire-and-forget: index title+meta embedding for semantic search
  storeArtifactEmbedding(row.id, params.title, meta).catch(() => { /* non-critical */ })
  return { id: row.id, updated: false }
}

/**
 * The text an artifact is embedded from: its title and its meta, the non-blank ones joined by one space. Every write of an
 * artifact embedding goes through this rule (the live write path and the PostgreSQL re-embed), so the two cannot drift.
 */
export function artifactEmbeddingText(title: string, meta: string): string {
  return [title, meta].filter(s => s?.trim()).join(' ')
}

/**
 * Generate and store a title+meta embedding for an artifact in vec_artifacts.
 * No-op when Ollama is unavailable or sqlite-vec extension is not loaded.
 */
export async function storeArtifactEmbedding(
  id: string,
  title: string,
  meta: string
): Promise<void> {
  const text = artifactEmbeddingText(title, meta)
  if (!text.trim()) return

  const embedding = await generateEmbedding(text).catch(() => null)
  if (!embedding) return

  // PostgreSQL: the side table, keyed by the artifact id (there is no rowid to look up).
  if (dbxDialect() === 'pg') {
    await setArtifactEmbedding(id, floatsToBlob(embedding))
    return
  }

  const rowRow = await dbx.get<{ rowid: number }>('SELECT rowid FROM artifacts WHERE id = ?', id)
  if (!rowRow) return

  // Encode as little-endian Float32 buffer (same format as vec_memories)
  const buf = Buffer.allocUnsafe(embedding.length * 4)
  for (let i = 0; i < embedding.length; i++) buf.writeFloatLE(embedding[i], i * 4)

  try {
    // A vec0 virtual table has no ON CONFLICT upsert, and INSERT OR REPLACE does not replace there either: the second
    // embedding of the same artifact (a renamed title, a changed meta) fails with "UNIQUE constraint failed on
    // vec_artifacts primary key", which the catch below swallowed, so the vector of a changed artifact stayed stale.
    // DELETE then INSERT in one transaction, until the pgvector phase replaces the table.
    await dbx.tx(async (tx) => {
      await tx.run('DELETE FROM vec_artifacts WHERE artifact_rowid = ?', BigInt(rowRow.rowid))
      await tx.run('INSERT INTO vec_artifacts(artifact_rowid, embedding) VALUES(?, ?)', BigInt(rowRow.rowid), buf)
    })
    const { c } = (await dbx.get('SELECT COUNT(*) as c FROM vec_artifacts')) as { c: number }
    if (c >= VEC_REBUILD_THRESHOLD) {
      logger.warn({ vec_count: c }, 'vec_artifacts index approaching rebuild threshold; consider running a periodic VACUUM or re-index')
    }
  } catch {
    // vec_artifacts is absent when sqlite-vec extension is unavailable -- graceful no-op
  }
}

/**
 * The PostgreSQL vector side of one artifact (phase 3, step 6b, c6): one embedding per artifact in the side table, a
 * re-embed replaces the value. A wrong-length or non-finite blob is refused by blobToVectorLiteral inside the try and
 * logged: the artifact is saved without an embedding, as on SQLite. Only the PostgreSQL dialect writes here.
 * Resolves true when the side row is written, false when it is not (the re-embed counts that as pending).
 */
export async function setArtifactEmbedding(id: string, embeddingBlob: Buffer): Promise<boolean> {
  if (dbxDialect() !== 'pg') return false
  try {
    const literal = blobToVectorLiteral(embeddingBlob)
    await dbx.tx(async (tx) => {
      await tx.run(
        'INSERT INTO artifact_embeddings (artifact_id, embedding) VALUES (?, ?::vector) ON CONFLICT (artifact_id) DO UPDATE SET embedding = EXCLUDED.embedding',
        id,
        literal,
      )
    })
    return true
  } catch (err) {
    logger.warn({ err, id }, 'artifact embedding not stored on PostgreSQL: the artifact is saved without it')
    return false
  }
}

/** Rows per keyset batch of the artifact re-embed. The embedder is the slow part, so the batch only bounds the read. */
export const ARTIFACT_REEMBED_BATCH_SIZE = 200

export interface ArtifactReembedResult {
  /** artifacts whose side row was written by this run */
  embedded: number
  /** artifacts the embedder did not answer for, or whose answer the write refused: no side row, the next run tries again */
  pending: number
  /** artifacts with no text to embed (a blank title and a blank meta): no side row, so every run counts them again */
  skipped: number
  /** keyset batches read */
  batches: number
}

interface ReembedRow {
  id: string
  title: string
  meta: string
}

/**
 * Embed, on PostgreSQL, every artifact that has no side row (P-G4). The `artifacts` table has no blob column, so a missing
 * vector (the embedder was down at save time, or a data move) can only be rebuilt from the same title + meta text as the live
 * write path (artifactEmbeddingText). Run by the operator command pg-embeddings-backfill. Resumable by design: the NOT EXISTS guard reads only the rows
 * without a side row, so an interrupted run continues where the side rows stop, and a second run over a complete table
 * embeds nothing. Serial (one embedding at a time), so a slow or absent Ollama costs time, not a burst of requests.
 * The job runs in `runAs.system('artifact-reembed')`: a job of the dashboard itself, not of a tenant.
 */
export function reembedArtifacts(batchSize: number = ARTIFACT_REEMBED_BATCH_SIZE): Promise<ArtifactReembedResult> {
  return runAs.system('artifact-reembed', () => reembedArtifactsRows(batchSize))
}

async function reembedArtifactsRows(batchSize: number): Promise<ArtifactReembedResult> {
  if (dbxDialect() !== 'pg') throw new Error('reembedArtifacts runs on the PostgreSQL backend only')
  let cursor = ''
  let embedded = 0
  let pending = 0
  let skipped = 0
  let batches = 0
  for (;;) {
    const rows = await dbx.all<ReembedRow>(
      `SELECT a.id, a.title, a.meta FROM artifacts a
       WHERE a.id > ?
         AND NOT EXISTS (SELECT 1 FROM artifact_embeddings e WHERE e.artifact_id = a.id)
       ORDER BY a.id
       LIMIT ?`,
      cursor,
      batchSize,
    )
    if (rows.length === 0) break
    batches++
    for (const row of rows) {
      const text = artifactEmbeddingText(row.title, row.meta)
      if (!text.trim()) {
        skipped++
        continue
      }
      const embedding = await generateEmbedding(text)
      if (!embedding) {
        pending++
        continue
      }
      if (await setArtifactEmbedding(row.id, floatsToBlob(embedding))) embedded++
      else pending++
    }
    cursor = rows[rows.length - 1]!.id
    if (rows.length < batchSize) break
  }
  return { embedded, pending, skipped, batches }
}

/**
 * The PostgreSQL phrase condition of the artifact search. The candidates come from the index as words ANDed (position-free,
 * so a phrase past the tsvector position ceiling is still a candidate); the phrase is then verified on the normalized text
 * of the candidate (title, meta and the body of the textual kinds, as indexed; a binary body is never a hit). No word gives
 * no row, as an empty phrase did before.
 */
function pgArtifactPhrase(q: string): { sql: string; params: unknown[] } {
  const cand = pgCandidateTsq(q)
  if (!cand) return { sql: 'FALSE', params: [] }
  // each part on its own: the index never runs a phrase from one part into the next (the title, the meta, the body)
  const body = "CASE WHEN a.kind = 'binary' THEN '' ELSE public.fts_bytes_text(a.content) END"
  const inTitle = pgPhraseIn('a.title', q)
  const inMeta = pgPhraseIn('a.meta', q)
  const inBody = pgPhraseIn(body, q)
  // a short artifact (body bytes, title and meta characters within the limit: fewer than 16383 words) takes the tsvector
  // phrase, which is exact there; a longer one takes the text check. The body bytes bound its characters from above.
  const short = `(octet_length(coalesce(a.content, '')) + length(coalesce(a.title, '')) + length(coalesce(a.meta, ''))) <= ${PG_PHRASE_VERIFY_CHARS}`
  const exactSql = `phraseto_tsquery(${PG_FTS_CONFIG}, public.fts_norm(?))`
  const verifySql = `((${inTitle.sql}) OR (${inMeta.sql}) OR (${inBody.sql}))`
  return {
    sql: `a.fts @@ (${cand.sql}) AND ((${short} AND a.fts @@ (${exactSql})) OR (NOT ${short} AND ${verifySql}))`,
    params: [...cand.params, q, ...inTitle.params, ...inMeta.params, ...inBody.params],
  }
}

export interface ListArtifactsOptions {
  agent?: string
  tenant_id?: string
  kind?: string
  q?: string
  limit?: number
  offset?: number
}

export async function listArtifacts(opts: ListArtifactsOptions = {}): Promise<ArtifactSummary[]> {
  const limit = Math.min(opts.limit ?? 50, 200)
  const offset = opts.offset ?? 0

  const agentBind  = opts.agent ? [opts.agent] : []
  const tenantBind = opts.tenant_id !== undefined ? [opts.tenant_id] : []
  const kindBind   = opts.kind && ARTIFACT_KINDS.has(opts.kind as ArtifactKind) ? [opts.kind] : []
  const q = opts.q?.trim()

  if (q && dbxDialect() === 'pg') {
    // PostgreSQL: one phrase (consecutive words) on the generated index: title, meta, and the body of the textual kinds.
    const phrase = pgArtifactPhrase(q)
    const agentCond  = agentBind.length  ? 'AND a.agent_id = ?'   : ''
    const tenantCond = tenantBind.length ? 'AND a.tenant_id = ?'  : ''
    const kindCond   = kindBind.length   ? 'AND a.kind = ?'       : ''
    return dbx.all<ArtifactSummary>(`
      SELECT a.id, a.agent_id, a.tenant_id, a.title, a.kind, a.mime, a.meta, a.source, a.cloud_url, a.created_at, a.updated_at
      FROM artifacts a
      WHERE ${phrase.sql}
      ${agentCond} ${tenantCond} ${kindCond}
      ORDER BY a.created_at DESC
      LIMIT ? OFFSET ?
    `, ...phrase.params, ...agentBind, ...tenantBind, ...kindBind, limit, offset)
  }
  if (q) {
    // FTS5 MATCH: searches title, meta JSON, and textual body of non-binary artifacts
    const agentCond  = agentBind.length  ? 'AND a.agent_id = ?'   : ''
    const tenantCond = tenantBind.length ? 'AND a.tenant_id = ?'  : ''
    const kindCond   = kindBind.length   ? 'AND a.kind = ?'       : ''
    return dbx.all<ArtifactSummary>(`
      SELECT a.id, a.agent_id, a.tenant_id, a.title, a.kind, a.mime, a.meta, a.source, a.cloud_url, a.created_at, a.updated_at
      FROM artifacts a
      WHERE a.rowid IN (SELECT rowid FROM artifacts_fts WHERE ${FTS_MATCH.artifact})
      ${agentCond} ${tenantCond} ${kindCond}
      ORDER BY a.created_at DESC
      LIMIT ? OFFSET ?
    `, ftsEscape(q), ...agentBind, ...tenantBind, ...kindBind, limit, offset)
  }

  const conditions: string[] = []
  if (agentBind.length)  conditions.push('agent_id = ?')
  if (tenantBind.length) conditions.push('tenant_id = ?')
  if (kindBind.length)   conditions.push('kind = ?')
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  return dbx.all<ArtifactSummary>(`
    SELECT id, agent_id, tenant_id, title, kind, mime, meta, source, cloud_url, created_at, updated_at
    FROM artifacts
    ${where}
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `, ...agentBind, ...tenantBind, ...kindBind, limit, offset)
}

// Grand-total count for the same filter shape listArtifacts() applies, so a
// paginated list can show "X-Y / total" without fetching every row. Kept as
// a separate query (not folded into listArtifacts) so existing callers that
// treat its return value as a plain array are unaffected.
export async function countArtifacts(opts: Omit<ListArtifactsOptions, 'limit' | 'offset'> = {}): Promise<number> {

  const agentBind  = opts.agent ? [opts.agent] : []
  const tenantBind = opts.tenant_id !== undefined ? [opts.tenant_id] : []
  const kindBind   = opts.kind && ARTIFACT_KINDS.has(opts.kind as ArtifactKind) ? [opts.kind] : []
  const q = opts.q?.trim()

  if (q && dbxDialect() === 'pg') {
    const agentCond  = agentBind.length  ? 'AND a.agent_id = ?'   : ''
    const tenantCond = tenantBind.length ? 'AND a.tenant_id = ?'  : ''
    const kindCond   = kindBind.length   ? 'AND a.kind = ?'       : ''
    const phrase = pgArtifactPhrase(q)
    const { c } = (await dbx.get(`
      SELECT COUNT(*) AS c
      FROM artifacts a
      WHERE ${phrase.sql}
      ${agentCond} ${tenantCond} ${kindCond}
    `, ...phrase.params, ...agentBind, ...tenantBind, ...kindBind)) as { c: number }
    return c
  }
  if (q) {
    const agentCond  = agentBind.length  ? 'AND a.agent_id = ?'   : ''
    const tenantCond = tenantBind.length ? 'AND a.tenant_id = ?'  : ''
    const kindCond   = kindBind.length   ? 'AND a.kind = ?'       : ''
    const { c } = (await dbx.get(`
      SELECT COUNT(*) AS c
      FROM artifacts a
      WHERE a.rowid IN (SELECT rowid FROM artifacts_fts WHERE ${FTS_MATCH.artifact})
      ${agentCond} ${tenantCond} ${kindCond}
    `, ftsEscape(q), ...agentBind, ...tenantBind, ...kindBind)) as { c: number }
    return c
  }

  const conditions: string[] = []
  if (agentBind.length)  conditions.push('agent_id = ?')
  if (tenantBind.length) conditions.push('tenant_id = ?')
  if (kindBind.length)   conditions.push('kind = ?')
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const { c } = (await dbx.get(`SELECT COUNT(*) AS c FROM artifacts ${where}`, ...agentBind, ...tenantBind, ...kindBind)) as { c: number }
  return c
}

// Escape FTS5 special characters to prevent query-syntax errors on user input.
// Wraps the term in double quotes so it is treated as a phrase, not as FTS5 operators.

export async function getArtifact(id: string): Promise<ArtifactRow | undefined> {
  return dbx.get<ArtifactRow>('SELECT * FROM artifacts WHERE id = ?', id)
}

export async function deleteArtifact(id: string): Promise<boolean> {
  const result = await dbx.run('DELETE FROM artifacts WHERE id = ?', id)
  return result.changes > 0
}

export const ARTIFACT_TITLE_MAX_LENGTH = 250

/**
 * Rename an artifact's title. Returns true on success, false when the id is
 * not found. The FTS index is updated automatically via the artifacts_fts_au
 * trigger defined in migration 0010.
 */
export async function renameArtifact(id: string, title: string): Promise<boolean> {
  const result = await dbx.run('UPDATE artifacts SET title = ? WHERE id = ?', title, id)
  if (result.changes === 0) return false
  // Re-index embedding so semantic search reflects the new title (fire-and-forget)
  const row = await dbx.get<{ meta: string }>('SELECT meta FROM artifacts WHERE id = ?', id)
  if (row) storeArtifactEmbedding(id, title, row.meta).catch(() => { /* non-critical */ })
  return true
}

export interface ArtifactStats {
  artifact_count: number
  /**
   * Number of rows in vec_artifacts (the sqlite-vec ANN index). -1 when there is no such table: sqlite-vec is unavailable
   * (SQLite), or the backend is PostgreSQL, which keeps its vectors in pgvector and has no vec_artifacts relation. A PG
   * install never sends the vec query, so it logs no error per call.
   */
  vec_count: number
  /** True when vec_count exceeds the rebuild-consideration threshold. Always false when vec_count is -1. */
  vec_rebuild_suggested: boolean
}

export async function getArtifactStats(): Promise<ArtifactStats> {
  const { c: artifact_count } = (await dbx.get('SELECT COUNT(*) as c FROM artifacts')) as { c: number }
  let vec_count = -1
  if (dbxDialect() !== 'pg') {
    try {
      const row = await dbx.get<{ c: number }>('SELECT COUNT(*) as c FROM vec_artifacts')
      if (row) vec_count = row.c
    } catch {
      // sqlite-vec extension unavailable -- graceful no-op
    }
  }
  return {
    artifact_count,
    vec_count,
    vec_rebuild_suggested: vec_count >= VEC_REBUILD_THRESHOLD,
  }
}
