// Split from the former monolithic src/db.ts (see db/index.ts for the
// re-export surface and boot orchestration).

import { OLLAMA_URL } from '../config.js'
import { getEffectiveSettingValue } from '../settings-store.js'
import { logger } from '../logger.js'
import { TOOL_TIMEOUTS } from '../tool-timeouts.js'
import { rerank } from '../reranker.js'


import { dbx, type SqlOps } from './facade.js'
import { Memory, reRankByRecency, searchAgentMemories } from './memory.js'
import { Tenant } from './observability.js'
import { ArtifactPointer } from './sessions.js'

const EMBED_MODEL = 'nomic-embed-text'

// Encode a float32 array as a little-endian binary buffer (4 bytes per value).
export function floatsToBlob(floats: number[]): Buffer {
  const buf = Buffer.allocUnsafe(floats.length * 4)
  for (let i = 0; i < floats.length; i++) buf.writeFloatLE(floats[i], i * 4)
  return buf
}

// Decode a Float32 BLOB back to a number array.
function blobToFloats(blob: Buffer): number[] {
  const count = blob.byteLength >>> 2
  const out = new Array<number>(count)
  for (let i = 0; i < count; i++) out[i] = blob.readFloatLE(i * 4)
  return out
}

/** The embedding size the vector column holds (migration 0007, vector(768)). */
export const EMBEDDING_DIM = 768

/**
 * The float32 embedding blob as the text literal pgvector reads ('[v1,v2,...]'). Refuses a blob that is not exactly
 * EMBEDDING_DIM float32 values, and a non-finite component (NaN, Infinity), so a failing embedder cannot reach the column.
 * Each value is printed as its double (the shortest decimal that parses back to the same double), and that double is the
 * float32 it came from: pgvector reads the decimal as the nearest float32, which is the original value.
 */
export function blobToVectorLiteral(blob: Buffer): string {
  if (blob.byteLength !== EMBEDDING_DIM * 4) {
    throw new Error(`embedding blob is ${blob.byteLength} bytes, expected ${EMBEDDING_DIM * 4} (${EMBEDDING_DIM} float32 values)`)
  }
  const parts = new Array<string>(EMBEDDING_DIM)
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    const v = blob.readFloatLE(i * 4)
    if (!Number.isFinite(v)) throw new Error(`embedding component ${i} is ${v}, not a finite value`)
    parts[i] = String(v)
  }
  return `[${parts.join(',')}]`
}

/** The PostgreSQL side tables the backfill fills, each from the blob column of its parent (phase 3, step 6b). */
const BACKFILL_TARGETS = {
  memory: { source: 'memories', sourceFilter: '', side: 'memory_embeddings', key: 'memory_id', idType: 'bigint', start: 0 },
  workspace_doc: {
    source: 'workspace_docs',
    // a binary document has no embedding on the write path either, so it is not selected
    sourceFilter: " AND s.content_type <> 'binary'",
    side: 'workspace_doc_embeddings',
    key: 'doc_id',
    idType: 'text',
    start: '',
  },
} as const

/** Rows per write statement: the statements of one batch run in one transaction, without a savepoint per row. */
const BACKFILL_WRITE_CHUNK = 100

export type VectorBackfillTarget = keyof typeof BACKFILL_TARGETS

export const VECTOR_BACKFILL_BATCH_SIZE = 2000

export interface VectorBackfillResult {
  /** rows whose side row was written by this run */
  embedded: number
  /** rows whose blob is not a valid embedding: counted and passed over (they have no side row, so every run counts them again) */
  skipped: number
  /** keyset batches read */
  batches: number
}

/**
 * Fill a PostgreSQL side table from the blob column of its parent (phase 3, step 6b, c7). The rows are read in keyset
 * batches ordered by id, and only rows that have a blob and no side row are read (NOT EXISTS). That guard is what makes the
 * run resumable: an interrupted run continues where the side rows stop, and a second run over a complete table embeds
 * nothing. A row whose blob is not a valid embedding is counted as skipped and the run goes on; it has no side row, so every
 * run reads and counts it again.
 * Writes: no savepoints. A batch is one transaction of INSERT ... SELECT statements, WRITE_CHUNK rows each, that join the
 * parent: a parent deleted meanwhile is simply not inserted, so there is no foreign-key error to catch. Savepoints per row
 * would be a subtransaction per row (2000 in a batch), which overflows the subtransaction cache and slows every other
 * session that takes a snapshot while the transaction runs.
 * ON CONFLICT DO NOTHING only guards a race with the live write seam (a side row written between the read and the insert
 * keeps its value). The cells run serially and do not cover that race; the NOT EXISTS guard is what they test.
 * The artifacts are not covered: their table has no blob column on PostgreSQL (reembedArtifacts rebuilds those).
 * Run by the operator command pg-embeddings-backfill: it repairs a row that has its blob and no side row (a failed side
 * write; the boot backfill only takes rows without a blob).
 */
export async function backfillPgEmbeddings(
  target: VectorBackfillTarget,
  batchSize: number = VECTOR_BACKFILL_BATCH_SIZE,
): Promise<VectorBackfillResult> {
  const t = BACKFILL_TARGETS[target]
  const select = `
    SELECT s.id, s.embedding_blob FROM ${t.source} s
    WHERE s.embedding_blob IS NOT NULL${t.sourceFilter}
      AND s.id > ?
      AND NOT EXISTS (SELECT 1 FROM ${t.side} e WHERE e.${t.key} = s.id)
    ORDER BY s.id
    LIMIT ?`
  // the parent join: a parent deleted after the read is not inserted, and the foreign key is never hit
  const insert = `INSERT INTO ${t.side} (${t.key}, embedding)
    SELECT v.id, v.vec_text::vector FROM unnest(?::${t.idType}[], ?::text[]) AS v(id, vec_text)
    JOIN ${t.source} p ON p.id = v.id
    ON CONFLICT (${t.key}) DO NOTHING
    RETURNING ${t.key}`
  let cursor: number | string = t.start
  let embedded = 0
  let skipped = 0
  let batches = 0
  for (;;) {
    const rows = await dbx.all<{ id: number | string; embedding_blob: Buffer }>(select, cursor, batchSize)
    if (rows.length === 0) break
    batches++
    const pending: { id: number | string; literal: string }[] = []
    for (const row of rows) {
      try {
        pending.push({ id: row.id, literal: blobToVectorLiteral(row.embedding_blob) })
      } catch (err) {
        skipped++
        logger.warn({ err, id: row.id, target }, 'embedding backfill: blob is not a valid embedding, row skipped')
      }
    }
    await dbx.tx(async (tx) => {
      for (let i = 0; i < pending.length; i += BACKFILL_WRITE_CHUNK) {
        const chunk = pending.slice(i, i + BACKFILL_WRITE_CHUNK)
        const inserted = await tx.all(insert, chunk.map((c) => c.id), chunk.map((c) => c.literal))
        embedded += inserted.length
      }
    })
    cursor = rows[rows.length - 1]!.id
    if (rows.length < batchSize) break
  }
  return { embedded, skipped, batches }
}

export async function generateEmbedding(text: string): Promise<number[] | null> {
  try {
    const resp = await fetch(`${OLLAMA_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: text.slice(0, 2000) }),
      signal: AbortSignal.timeout(TOOL_TIMEOUTS['ollama-embedding']),
    })
    const data = await resp.json() as { embedding?: number[] }
    return data.embedding || null
  } catch (err) {
    // Debug-level so it doesn't spam default INFO logs when Ollama isn't
    // running (the common case on most user machines). Enables "why does
    // hybrid search only return FTS results?" diagnostics without noise.
    logger.debug({ err, ollamaUrl: OLLAMA_URL }, 'Embedding generation failed (Ollama not running?)')
    return null
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0, normA = 0, normB = 0
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB))
}

// Over-fetch factor for cross-encoder reranking: retrieve N*RERANK_FACTOR
// candidates from ANN/cosine, then let the reranker pick the best N.
const RERANK_FACTOR = 5

// Recency decay for vector search: score = base * exp(-lambda * age_days).
// Half-life = ln(2)/0.02 ≈ 35 days. Distinct from the FTS reRankByRecency
// blend (which operates on BM25 rank, not cosine/ANN scores) -- no overlap.
const VECTOR_RECENCY_LAMBDA = 0.02

function vectorRecencyDecay(createdAt: number, nowSec: number): number {
  const ageDays = (nowSec - createdAt) / 86400
  return Math.exp(-VECTOR_RECENCY_LAMBDA * ageDays)
}

/**
 * The memory candidates of a vector search on pgvector (phase 3, step 6b, c4). The scope (the agent or shared, and the
 * tenant) is applied in SQL BEFORE the distance order, so a hit never comes from another scope, and a large tenant does
 * not crowd a small one out of the top k. `<->` is the L2 distance. Same recency blend as the ANN path.
 */
async function pgVectorCandidates(agentId: string, queryEmbedding: number[], limit: number, tenantId: string | undefined, nowSec: number): Promise<Memory[]> {
  const literal = blobToVectorLiteral(floatsToBlob(queryEmbedding))
  const tenantSql = tenantId ? ' AND m.tenant_id = ?' : ''
  const tenantParams: unknown[] = tenantId ? [tenantId] : []
  const rows = await dbx.all<Memory & { distance: number }>(`
    SELECT m.*, e.embedding <-> ?::vector AS distance
    FROM memory_embeddings e
    JOIN memories m ON m.id = e.memory_id
    WHERE (m.agent_id = ? OR m.category = 'shared')${tenantSql}
    ORDER BY distance, m.id
    LIMIT ?`, literal, agentId, ...tenantParams, limit * RERANK_FACTOR)
  const distMap = new Map(rows.map(r => [r.id, Number(r.distance)]))
  const memories = rows.map(({ distance: _distance, ...m }) => m as Memory)
  memories.sort((a, b) => {
    const sA = (1 / (1 + (distMap.get(a.id) ?? Infinity))) * vectorRecencyDecay(a.created_at, nowSec)
    const sB = (1 / (1 + (distMap.get(b.id) ?? Infinity))) * vectorRecencyDecay(b.created_at, nowSec)
    return sB - sA
  })
  return memories
}

export async function vectorSearch(
  agentId: string,
  queryEmbedding: number[],
  limit: number = 10,
  crossAgent: boolean = false,
  tenantId?: string
): Promise<Memory[]> {
  let candidates: Memory[] = []
  const nowSec = Math.floor(Date.now() / 1000)
  // Tenant clause applied to non-crossAgent paths only. crossAgent is the
  // graph link-building path (linkToNeighbors) which intentionally crosses
  // agent and tenant boundaries to build the structural knowledge graph.
  const tc = (!crossAgent && tenantId) ? ' AND tenant_id = ?' : ''
  const tp = (!crossAgent && tenantId) ? [tenantId] : []

  // The pgvector search, filter first. crossAgent (the link-building path) stays on the blob full-scan below.
  // A failure (a wrong-length query vector, the table missing) falls back to that full-scan, logged.
  if (!crossAgent) {
    try {
      candidates = await pgVectorCandidates(agentId, queryEmbedding, limit, tenantId, nowSec)
    } catch (err) {
      logger.debug({ err }, 'pgvector search failed, falling back to BLOB cosine similarity')
    }
  }

  // crossAgent skips the index search entirely: the side rows cover only the
  // memories that were embedded or backfilled, so their hit set is incomplete
  // for cross-fleet searches. BLOB full-scan is the safe path because it reads
  // directly from the source of truth.
  if (candidates.length === 0) {
    // BLOB cosine fallback: full-scan. Recall ranks by cosine * recency decay;
    // crossAgent (link-building) ranks by pure cosine -- see the scoring note below.
    // crossAgent: skip agent_id/shared filter (same reason as ANN path above).
    const rows = crossAgent
      ? (await dbx.all<Memory>("SELECT * FROM memories WHERE embedding_blob IS NOT NULL OR embedding IS NOT NULL"))
      : (await dbx.all<Memory>(`SELECT * FROM memories WHERE (embedding_blob IS NOT NULL OR embedding IS NOT NULL) AND (agent_id = ? OR category = 'shared')${tc}`, agentId, ...tp))

    const scored = rows.map(m => {
      try {
        const emb: number[] = m.embedding_blob
          ? blobToFloats(m.embedding_blob as Buffer)
          : JSON.parse(m.embedding!) as number[]
        const sim = cosineSimilarity(queryEmbedding, emb)
        // crossAgent is the graph link-building path (linkToNeighbors): rank by
        // pure similarity. The recency decay is a recall-time bias meant to
        // surface fresh memories in search; applying it here suppresses older
        // but genuinely-similar neighbors, which is exactly wrong when wiring the
        // structural graph. Symptom it fixes: a batch of freshly imported docs
        // (decay ~1.0) crowds every neighbor slot with other fresh imports, so
        // established agent memories (decay <1) never get linked even when their
        // cosine is well above the threshold -- imports end up connected only to
        // each other. Recall (crossAgent=false) keeps the recency weighting.
        return { memory: m, score: crossAgent ? sim : sim * vectorRecencyDecay(m.created_at, nowSec) }
      } catch {
        return { memory: m, score: 0 }
      }
    })

    scored.sort((a, b) => b.score - a.score)
    candidates = scored.slice(0, limit * RERANK_FACTOR).map(s => s.memory)
  }

  return candidates.slice(0, limit)
}

// Decay applied to 1-hop neighbor scores added during graph traversal.
// Keeps linked memories visible without letting them outrank direct hits.
const LINK_TRAVERSAL_DECAY = 0.5

export async function hybridSearch(agentId: string, query: string, limit: number = 10, tenantId?: string): Promise<Memory[]> {
  const k = 60 // RRF constant

  // Full-text results
  const ftsResults = await searchAgentMemories(agentId, query, limit * 2, tenantId)

  // Vector results
  const queryEmbedding = await generateEmbedding(query)
  const vecResults = queryEmbedding ? await vectorSearch(agentId, queryEmbedding, limit * 2, false, tenantId) : []

  // Reciprocal Rank Fusion
  const scores: Map<number, number> = new Map()
  const byId: Map<number, Memory> = new Map()

  ftsResults.forEach((m, rank) => {
    scores.set(m.id, (scores.get(m.id) || 0) + 1 / (k + rank + 1))
    byId.set(m.id, m)
  })

  vecResults.forEach((m, rank) => {
    scores.set(m.id, (scores.get(m.id) || 0) + 1 / (k + rank + 1))
    byId.set(m.id, m)
  })

  // 1-hop graph traversal: expand the top-ranked hits by their linked neighbors.
  // Neighbors receive a decayed fraction of the source memory's RRF score so
  // they surface as contextual context without displacing direct hits.
  const topIds = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id)
  for (const srcId of topIds) {
    const srcScore = scores.get(srcId) ?? 0
    const neighbors = await getMemoryNeighbors(srcId, 5)
    for (const { memory, weight } of neighbors) {
      if (byId.has(memory.id)) continue  // already in result set, don't double-add
      const neighborScore = srcScore * weight * LINK_TRAVERSAL_DECAY
      scores.set(memory.id, (scores.get(memory.id) || 0) + neighborScore)
      byId.set(memory.id, memory)
    }
  }

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1])

  // Pipeline step 3: cross-encoder reranker applied to the fused RRF list so
  // the final order seen by callers reflects semantic relevance, not just
  // BM25+cosine rank fusion. Only when flag is ON (default OFF).
  if (getEffectiveSettingValue('MEMORY_RERANK_ENABLED') === '1') {
    // The pool the cross-encoder sees is smaller than the list the retrieval over-fetched (RERANK_FACTOR): its cost
    // grows with the pool, and it is never smaller than the number of results asked for.
    const poolSize = Math.max(limit, Math.min(
      limit * Number(getEffectiveSettingValue('MEMORY_RERANK_CANDIDATE_FACTOR')),
      Number(getEffectiveSettingValue('MEMORY_RERANK_MAX_CANDIDATES')),
    ))
    const fusedList = ranked.slice(0, poolSize).map(([id]) => byId.get(id)!)
    if (fusedList.length > 0) {
      try {
        return await rerank(query, fusedList, {
          topK: limit,
          maxLength: Number(getEffectiveSettingValue('MEMORY_RERANK_MAX_LENGTH')),
          budgetMs: Number(getEffectiveSettingValue('MEMORY_RERANK_BUDGET_MS')),
        })
      } catch (err) {
        logger.debug({ err }, 'hybridSearch: reranker threw unexpectedly, returning RRF order')
        return fusedList.slice(0, limit)
      }
    }
  }

  return ranked.slice(0, limit).map(([id]) => byId.get(id)!)
}

export async function backfillEmbeddings(): Promise<number> {
  const rows = (await dbx.all('SELECT id, content, keywords FROM memories WHERE embedding_blob IS NULL')) as { id: number; content: string; keywords: string | null }[]
  let count = 0
  for (const row of rows) {
    const text = row.content + (row.keywords ? ' ' + row.keywords : '')
    const emb = await generateEmbedding(text)
    if (emb) {
      const blob = floatsToBlob(emb)
      await dbx.run('UPDATE memories SET embedding_blob = ? WHERE id = ?', blob, row.id)
      await syncVecMemoryEmbeddingUpdate(row.id, blob)
      count++
    }
    // Small delay to not overwhelm Ollama
    await new Promise(r => setTimeout(r, 100))
  }
  return count
}

// Application-level sync of the memory embedding side table (memory_embeddings, one row per memory). Call these wherever the
// application writes to `memories`: a parent delete cascades to the side row by itself; these cover the writes that keep
// the parent (an import replacing a stale vector, a re-embed). Inside a dbx.tx body the statement joins that transaction,
// so a rollback takes it back with the rest; outside one it runs in a transaction of its own.
export async function syncVecMemoryDelete(id: number): Promise<void> {
  // PostgreSQL: the side row goes (a parent delete cascades by itself; this covers a parent that stays, e.g. an import
  // replacing a stale vector). Best effort: a failure is logged, the memory is kept.
  try {
    await dbx.tx(async (tx) => { await tx.run('DELETE FROM memory_embeddings WHERE memory_id = ?', id) })
  } catch (err) {
    logger.warn({ err, memoryId: id }, 'memory embedding not removed on PostgreSQL')
  }
}

export async function syncVecMemoryEmbeddingUpdate(id: number, embeddingBlob: Buffer): Promise<void> {
  // PostgreSQL: one embedding per memory; a re-embed replaces the value. Best effort: a wrong-length or non-finite
  // blob is refused by blobToVectorLiteral, logged, and the memory is saved without an embedding (the save never fails
  // here; the statement runs in a transaction of its own, or as a savepoint inside an open one, so a failure cannot abort
  // the enclosing transaction).
  try {
    const literal = blobToVectorLiteral(embeddingBlob)
    await dbx.tx(async (tx) => {
      await tx.run(
        'INSERT INTO memory_embeddings (memory_id, embedding) VALUES (?, ?::vector) ON CONFLICT (memory_id) DO UPDATE SET embedding = EXCLUDED.embedding',
        id,
        literal,
      )
    })
  } catch (err) {
    logger.warn({ err, memoryId: id }, 'memory embedding not stored on PostgreSQL: the memory is saved without it')
  }
}

// ── Import shadow row backfill ────────────────────────────────────────────────

// ── Memory links (F1/F2/F3 semantic graph) ───────────────────────────────────

export interface MemoryLink {
  id: number
  src_id: number
  dst_id: number
  link_type: 'semantic' | 'explicit' | 'entity' | 'cooccurrence'
  weight: number
  created_at: number
  last_traversed_at: number | null
}

/**
 * Upsert a directed link between two memories. If (src, dst, type) already
 * exists the weight is replaced with the new value (ON CONFLICT DO UPDATE).
 * Returns the row id of the upserted link.
 *
 * The table only accepts 0 < weight <= 1. A cosine similarity computed in floating point can land a rounding
 * error above 1 for (near-)identical embeddings (observed: 1 + 2.2e-16), so a weight within WEIGHT_ROUNDING_TOLERANCE
 * above 1 is stored as 1. Anything further out (1.5, Infinity), NaN and a non-positive weight are a caller bug and
 * still fail the CHECK, loudly.
 */
export const WEIGHT_ROUNDING_TOLERANCE = 1e-9

export async function upsertMemoryLink(
  srcId: number,
  dstId: number,
  linkType: MemoryLink['link_type'],
  rawWeight: number,
  // The transaction handle when the caller writes several links in one dbx.tx: the statement then runs on it.
  h: SqlOps = dbx,
): Promise<number> {
  const weight = rawWeight > 1 && rawWeight <= 1 + WEIGHT_ROUNDING_TOLERANCE ? 1 : rawWeight
  // RETURNING gives the row's own id on the update path too (lastInsertRowid
  // would be whatever this connection inserted last).
  const row = await h.get<{ id: number }>(
    `INSERT INTO memory_links (src_id, dst_id, link_type, weight)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(src_id, dst_id, link_type) DO UPDATE SET weight = excluded.weight, last_traversed_at = unixepoch()
     RETURNING id`,
    srcId, dstId, linkType, weight,
  )
  return row!.id
}

/**
 * Return the 1-hop neighbors reachable from srcId, ordered by weight desc.
 * Updates last_traversed_at on the traversed edges.
 */
export async function getMemoryNeighbors(srcId: number, limit = 10): Promise<{ memory: Memory; weight: number }[]> {
  // Touch traversal timestamp
  await dbx.run('UPDATE memory_links SET last_traversed_at = unixepoch() WHERE src_id = ?', srcId)

  const rows = (await dbx.all(`SELECT m.*, ml.weight
     FROM memory_links ml
     JOIN memories m ON m.id = ml.dst_id
     WHERE ml.src_id = ?
     ORDER BY ml.weight DESC
     LIMIT ?`, srcId, limit)) as (Memory & { weight: number })[]

  return rows.map(r => ({ memory: r, weight: r.weight }))
}

/**
 * Delete links whose weight has decayed below threshold or whose endpoints
 * no longer exist. Returns the count of removed links.
 */
/**
 * Return all memory_links where either endpoint is in the given id set.
 * Used by the dashboard graph to fetch edges for a loaded set of memories.
 */
export async function getLinksForMemories(ids: number[]): Promise<MemoryLink[]> {
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(',')
  return dbx.all<MemoryLink>(`SELECT * FROM memory_links
     WHERE src_id IN (${placeholders}) OR dst_id IN (${placeholders})
     ORDER BY weight DESC`, ...ids, ...ids)
}

const DEFAULT_LINK_WEIGHT_THRESHOLD = 0.1
const DECAYED_LINK_WHERE = 'weight < ?'

export async function pruneMemoryLinks(weightThreshold = DEFAULT_LINK_WEIGHT_THRESHOLD): Promise<number> {
  const result = (await dbx.run(`DELETE FROM memory_links WHERE ${DECAYED_LINK_WHERE}`, weightThreshold)) as { changes: number }
  return result.changes
}

/** How many links of the calling context the prune would delete, counted in a READ ONLY transaction. */
export async function countPrunableMemoryLinks(weightThreshold = DEFAULT_LINK_WEIGHT_THRESHOLD): Promise<number> {
  return dbx.tx(async (tx) => {
    await tx.run('SET TRANSACTION READ ONLY')
    const row = await tx.get<{ c: number }>(`SELECT COUNT(*) AS c FROM memory_links WHERE ${DECAYED_LINK_WHERE}`, weightThreshold)
    return Number(row!.c)
  })
}

/**
 * Create semantic links from a newly saved memory to its top-N cosine
 * neighbors. Skips if no embedding available. Returns link count created.
 */
export async function linkToNeighbors(memoryId: number, maxNeighbors = 5, similarityThreshold = 0.75): Promise<number> {
  const row = await dbx.get<{ embedding_blob: Buffer | null }>('SELECT embedding_blob FROM memories WHERE id = ?', memoryId)
  if (!row?.embedding_blob) return 0

  const agentRow = await dbx.get<{ agent_id: string | null }>('SELECT agent_id FROM memories WHERE id = ?', memoryId)
  if (!agentRow?.agent_id) return 0

  const queryVec = blobToFloats(row.embedding_blob)
  // Import shadow rows (agent_id='import') must search the full fleet so they
  // can link against memories from all agents, not only other import rows.
  const crossAgent = agentRow.agent_id === 'import'
  // Import nodes have lower average cosine similarity (~0.66-0.70) because they
  // are crawled documents, not agent-authored memories. Use a lower threshold so
  // edges actually form. Regular agent memories keep the caller-supplied default.
  const effectiveThreshold = crossAgent ? Math.min(similarityThreshold, 0.65) : similarityThreshold
  const candidates = await vectorSearch(agentRow.agent_id, queryVec, maxNeighbors + 1, crossAgent)

  const wanted: { id: number; sim: number }[] = []
  for (const candidate of candidates) {
    if (candidate.id === memoryId) continue
    const candBlob = await dbx.get<{ embedding_blob: Buffer | null }>('SELECT embedding_blob FROM memories WHERE id = ?', candidate.id)
    if (!candBlob?.embedding_blob) continue
    const sim = cosineSimilarity(queryVec, blobToFloats(candBlob.embedding_blob))
    // NaN (a zero vector on either side) and sim <= 0 (a caller threshold of 0 or below) are no link: the table
    // takes weights in (0, 1] only.
    if (!(sim > 0) || sim < effectiveThreshold) continue
    wanted.push({ id: candidate.id, sim })
    if (wanted.length >= maxNeighbors) break
  }
  // All of this memory's links or none: a failing write rolls back the links already written for it, so a memory
  // reported as failed never keeps half its neighbours.
  // Every statement runs on the transaction handle, none on dbx; the embedding and the neighbour search are above.
  await dbx.tx(async (tx) => {
    for (const w of wanted) await upsertMemoryLink(memoryId, w.id, 'semantic', w.sim, tx)
  })
  return wanted.length
}

export interface LinkMaintenanceResult {
  reembedded: number
  linksCreated: number
  /** memories whose links could not be written (rolled back); the run goes on without them, see the warn log */
  linksFailed: number
  /** memories the run tried to link, the denominator of linksFailed */
  memoriesAttempted: number
  linksPruned: number
  orphans: number
}

/**
 * True when so many memories failed that the cause is the environment (disk, index, lock, schema) and not one bad
 * memory: at least two failed and more than half of those attempted. The run is then a failed run (the route
 * answers 500, the nightly task fails). Fewer failures are a partial result: the run succeeds, `linksFailed` says
 * how many, and the maintenance task reports it as a finding.
 */
export function linkMaintenanceFailedSystemically(r: Pick<LinkMaintenanceResult, 'linksFailed' | 'memoriesAttempted'>): boolean {
  return r.linksFailed >= 2 && r.linksFailed * 2 > r.memoriesAttempted
}

/**
 * Periodic maintenance for the memory link graph:
 * 1. Embed the memories that still have no embedding and were touched within maxAge (default 7 days).
 * 2. Create/refresh neighbor links for the memories with an embedding that were touched within maxAge.
 *    "Touched" is COALESCE(updated_at, created_at): saveMemory leaves updated_at NULL, so a memory nobody edited
 *    counts from its creation time.
 * 3. Prune links below weightThreshold.
 * 4. Count orphan memories: have embedding but 0 outgoing links.
 *
 * Designed to run as a heartbeat scheduled task (e.g. nightly). All steps
 * are best-effort -- Ollama unavailability yields reembedded=0.
 */
export async function runLinkMaintenance(opts: {
  weightThreshold?: number
  maxAge?: number   // seconds: only re-link memories updated within this window
} = {}): Promise<LinkMaintenanceResult> {
  const { weightThreshold = DEFAULT_LINK_WEIGHT_THRESHOLD, maxAge = 7 * 86400 } = opts
  const cutoff = Math.floor(Date.now() / 1000) - maxAge

  // saveMemory does not write updated_at, so a memory nobody edited has it NULL: `NULL >= cutoff` is never true, and
  // the nightly run would not see it. COALESCE takes the creation time for it.
  // Step 1: backfill embeddings for memories updated recently that lack one
  const needsEmbed = (await dbx.all(`SELECT id, content, keywords FROM memories
     WHERE embedding_blob IS NULL AND COALESCE(updated_at, created_at) >= ?`, cutoff)) as { id: number; content: string; keywords: string | null }[]

  let reembedded = 0
  for (const row of needsEmbed) {
    const text = row.content + (row.keywords ? ' ' + row.keywords : '')
    const emb = await generateEmbedding(text)
    if (emb) {
      const blob = floatsToBlob(emb)
      await dbx.run('UPDATE memories SET embedding_blob = ? WHERE id = ?', blob, row.id)
      await syncVecMemoryEmbeddingUpdate(row.id, blob)
      reembedded++
    }
  }

  // Step 2: re-link memories with embedding updated recently
  const toLink = (await dbx.all(`SELECT id FROM memories WHERE embedding_blob IS NOT NULL AND COALESCE(updated_at, created_at) >= ?`, cutoff)) as { id: number }[]

  // One memory whose links cannot be written must not stop the run for all the others (and keep the nightly
  // maintenance failing): it is logged and counted, the run goes on.
  let linksCreated = 0
  let linksFailed = 0
  for (const { id } of toLink) {
    try {
      linksCreated += await linkToNeighbors(id)
    } catch (err) {
      linksFailed++
      // The code and the class only: the message and detail of a database error can quote the row that was refused.
      const { code, name } = err as { code?: string; name?: string }
      logger.warn({ code, errorName: name, memoryId: id }, 'Link maintenance: linking a memory failed, continuing')
    }
  }

  // Step 3: prune decayed links
  const linksPruned = await pruneMemoryLinks(weightThreshold)

  // Step 4: count orphans (have embedding, 0 outgoing semantic links)
  const orphanRow = (await dbx.get(`SELECT COUNT(*) AS c FROM memories
     WHERE embedding_blob IS NOT NULL
       AND id NOT IN (SELECT DISTINCT src_id FROM memory_links WHERE link_type = 'semantic')`)) as { c: number }
  const orphans = orphanRow.c

  const memoriesAttempted = toLink.length
  logger.info({ reembedded, linksCreated, linksFailed, memoriesAttempted, linksPruned, orphans }, 'Link maintenance complete')
  return { reembedded, linksCreated, linksFailed, memoriesAttempted, linksPruned, orphans }
}

/**
 * The artifact vector search of a query text: the query is embedded and ranked in pgvector (artifact_embeddings).
 * Returns no hits when no embedding can be made (Ollama down), as before.
 */
export async function searchArtifactsByVector(
  query: string,
  limit = 10,
  scope?: { tenantId?: string },
): Promise<ArtifactPointer[]> {
  const pgEmbedding = await generateEmbedding(query)
  if (!pgEmbedding) return []
  return pgVectorArtifacts(pgEmbedding, limit, scope)
}

/**
 * The artifact vector hits of a query embedding on PostgreSQL. The optional tenant scope is applied
 * in SQL before the distance order, so a hit never crosses it. `<->` is the L2 distance; ties fall to the smaller id.
 * Exported so the cells need no embedder.
 */
export async function pgVectorArtifacts(
  queryEmbedding: number[],
  limit: number,
  scope?: { tenantId?: string },
): Promise<ArtifactPointer[]> {
  try {
    const literal = blobToVectorLiteral(floatsToBlob(queryEmbedding))
    const conds: string[] = []
    const params: unknown[] = [literal]
    if (scope?.tenantId !== undefined) { conds.push('a.tenant_id = ?'); params.push(scope.tenantId) }
    params.push(limit)
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : ''
    const rows = (await dbx.all(`
      SELECT a.id, a.title, a.kind, a.created_at, e.embedding <-> ?::vector AS distance
      FROM artifact_embeddings e
      JOIN artifacts a ON a.id = e.artifact_id
      ${where}
      ORDER BY distance, a.id
      LIMIT ?
    `, ...params)) as { id: string; title: string; kind: string; created_at: number; distance: number }[]
    return rows.map(a => ({ id: a.id, title: a.title, kind: a.kind, created_at: a.created_at, score: 1 / (1 + a.distance) }))
  } catch (err) {
    logger.debug({ err }, 'pgVectorArtifacts: pgvector query failed')
    return []
  }
}
