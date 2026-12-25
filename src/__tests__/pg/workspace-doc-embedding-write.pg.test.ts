// The write path of a workspace document's embedding on PostgreSQL: a save or a patch that carries an embedding writes its side-table
// row, a second save of the same key keeps exactly one row, and storeWorkspaceDocEmbedding (the production write after a save) writes
// the row of the document. The SQLite file workspace-vec-index.test.ts pinned these on the vec0 side table; these are the PostgreSQL side.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import { saveWorkspaceDoc, patchWorkspaceDoc, storeWorkspaceDocEmbedding } from '../../db/workspace.js'
import { generateEmbedding, floatsToBlob } from '../../db/vector.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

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
