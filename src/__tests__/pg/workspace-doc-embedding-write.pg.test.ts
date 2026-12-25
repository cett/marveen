// The write path of a workspace document's embedding on PostgreSQL: a save or a patch that carries an embedding writes its side-table
// row, a second save of the same key keeps exactly one row, and storeWorkspaceDocEmbedding (the production write after a save) writes
// the row of the document. The SQLite file workspace-vec-index.test.ts pinned these on the vec0 side table; these are the PostgreSQL side.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { saveWorkspaceDoc, patchWorkspaceDoc, storeWorkspaceDocEmbedding, backfillWorkspaceDocs } from '../../db/workspace.js'
import { generateEmbedding, floatsToBlob } from '../../db/vector.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { refuseWriteSql } from '../helpers/refuse-write.js'

vi.mock('../../db/vector.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../db/vector.js')>()
  return { ...orig, generateEmbedding: vi.fn(orig.generateEmbedding) }
})

let db: PgTestDb

beforeAll(async () => {
  db = await createPgTestDb()
  setBackend(createPgDbx(db.pool), 'pg')
})

afterAll(async () => {
  setBackend(null)
  if (db) await db.close()
})

beforeEach(() => {
  vi.mocked(generateEmbedding).mockClear()
})

const VEC = new Array(768).fill(0).map((_, i) => Math.sin(i))
const VEC2 = new Array(768).fill(0).map((_, i) => Math.cos(i))
const blob = (v: number[]) => floatsToBlob(v)
const base = { agent_id: 'agent-a', tenant_id: 'default', content_type: 'text' as const, type: 'notes' as const }

async function embeddingRows(id: string): Promise<number> {
  return Number((await db.pool.query('SELECT count(*)::int AS n FROM workspace_doc_embeddings WHERE doc_id = $1', [id])).rows[0].n)
}

describe('a workspace document embedding is written with its document on PostgreSQL', () => {
  it('a save with an embedding writes the row; a second save of the same key keeps exactly one row', async () => {
    const a = await saveWorkspaceDoc({ ...base, doc_key: 'pg-k', title: 't', content: 'c', embedding_blob: blob(VEC) })
    expect(await embeddingRows(a.id)).toBe(1)
    const b = await saveWorkspaceDoc({ ...base, doc_key: 'pg-k', title: 't2', content: 'c2', embedding_blob: blob(VEC2) })
    expect(b.id).toBe(a.id)
    expect(await embeddingRows(a.id)).toBe(1)
  })

  it('a patch with an embedding writes the row of a document that had none', async () => {
    const a = await saveWorkspaceDoc({ ...base, doc_key: 'pg-p', title: 't', content: 'c' })
    expect(await embeddingRows(a.id)).toBe(0)
    await patchWorkspaceDoc(a.id, { title: 'x', embedding_blob: blob(VEC) })
    expect(await embeddingRows(a.id)).toBe(1)
  })

  it('storeWorkspaceDocEmbedding writes the row of the saved document from its text', async () => {
    const a = await saveWorkspaceDoc({ ...base, doc_key: 'pg-s', title: 't', content: 'c' })
    vi.mocked(generateEmbedding).mockResolvedValueOnce(VEC)
    await storeWorkspaceDocEmbedding(a.id, 'agent-a', 'default', 'some text')
    expect(vi.mocked(generateEmbedding)).toHaveBeenCalledOnce()
    expect(await embeddingRows(a.id)).toBe(1)
  })
})

async function storedEmbedding(id: string): Promise<string | null> {
  const r = await db.pool.query('SELECT embedding::text AS v FROM workspace_doc_embeddings WHERE doc_id = $1', [id])
  return (r.rows[0]?.v as string | undefined) ?? null
}

/** The second write of a document that already has an embedding: a save under the same key, or a patch. */
async function writeAgain(kind: 'save' | 'patch', id: string, docKey: string, embedding: Buffer): Promise<string | undefined> {
  if (kind === 'patch') return (await patchWorkspaceDoc(id, { title: 'after', embedding_blob: embedding }))?.title
  return (await saveWorkspaceDoc({ ...base, doc_key: docKey, title: 'after', content: 'c2', embedding_blob: embedding })).title
}

describe('a side-row write that fails costs neither the document nor its earlier embedding', () => {
  it.each(['save', 'patch'] as const)('a blob of the wrong length (%s)', async (kind) => {
    const a = await saveWorkspaceDoc({ ...base, doc_key: `pg-short-${kind}`, title: 'before', content: 'c', embedding_blob: blob(VEC) })
    const before = await storedEmbedding(a.id)
    expect(before).not.toBeNull()
    expect(await writeAgain(kind, a.id, `pg-short-${kind}`, blob([1, 2, 3]))).toBe('after')
    expect(await storedEmbedding(a.id)).toBe(before)
  })

  it.each(['save', 'patch'] as const)('an insert the database refuses is rolled back to its savepoint (%s)', async (kind) => {
    const a = await saveWorkspaceDoc({ ...base, doc_key: `pg-refused-${kind}`, title: 'before', content: 'c', embedding_blob: blob(VEC) })
    const before = await storedEmbedding(a.id)
    await db.pool.query(refuseWriteSql('pg', { name: 'refuse_doc_embedding', table: 'workspace_doc_embeddings', message: 'refused' }))
    try {
      // without the savepoint the refused statement aborts the whole transaction, and the document update is lost with it
      expect(await writeAgain(kind, a.id, `pg-refused-${kind}`, blob(VEC2))).toBe('after')
    } finally {
      await db.pool.query('DROP FUNCTION refuse_doc_embedding() CASCADE')
    }
    const row = (await db.pool.query('SELECT title FROM workspace_docs WHERE id = $1', [a.id])).rows[0]
    expect(row.title).toBe('after')
    expect(await storedEmbedding(a.id)).toBe(before)
  })
})

describe('backfillWorkspaceDocs on PostgreSQL', () => {
  it('writes the embedding row, and no transaction is open while the embedding call is pending', async () => {
    await db.pool.query('DELETE FROM workspace_docs')
    const a = await saveWorkspaceDoc({ ...base, doc_key: 'pg-bf', title: 't', content: 'text to embed' })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(generateEmbedding).mockImplementationOnce(async () => {
      await gate
      return VEC
    })
    const pending = backfillWorkspaceDocs()
    await vi.waitFor(() => { expect(vi.mocked(generateEmbedding)).toHaveBeenCalledOnce() })
    const idle = await db.pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
    )
    release()
    expect(await pending).toBe(1)
    expect(idle.rows[0].n).toBe(0)
    expect(await embeddingRows(a.id)).toBe(1)
  })
})
