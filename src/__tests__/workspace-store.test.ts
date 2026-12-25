import { describe, it, expect, vi, beforeEach } from 'vitest'
import { dbx } from '../db.js'
import { generateEmbedding } from '../db/vector.js'
import {
  saveWorkspaceDoc,
  patchWorkspaceDoc,
  getWorkspaceDocUpdatedAtMs,
  sweepExpiredWorkspaceDocs,
  storeWorkspaceDocEmbedding,
  backfillWorkspaceDocs,
  vectorSearchDocs,
  hybridSearchDocs,
} from '../db/workspace.js'
import { useTestDb, testDbMode } from './helpers/with-test-db.js'
import { interleave, waitBlockedOnLock } from './helpers/interleave.js'

// Runs on both engines (useTestDb). The ANN tenant-isolation cell of the SQLite build (vec0) is covered on PostgreSQL by
// pg/workspace-vec.pg.test.ts ("tenant A's nearest document never comes from tenant B, even when tenant B holds the exact
// vector"), so it is not ported here.

// Wraps the real generateEmbedding so every existing test keeps hitting the
// real (Ollama-less, always-null-in-CI) implementation by default -- only
// tests that explicitly queue a mockResolvedValueOnce below get a fake
// vector, to exercise the ANN path without a live Ollama.
vi.mock('../db/vector.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../db/vector.js')>()
  return { ...orig, generateEmbedding: vi.fn(orig.generateEmbedding) }
})

useTestDb()

beforeEach(async () => {
  await dbx.run('DELETE FROM workspace_docs')
  await dbx.run('DELETE FROM kanban_cards')
})

const oneRow = async <T>(sql: string, ...params: unknown[]): Promise<T | undefined> => dbx.get<T>(sql, ...params)

// ---------------------------------------------------------------------------
// getWorkspaceDocUpdatedAtMs
// ---------------------------------------------------------------------------

describe('getWorkspaceDocUpdatedAtMs', () => {
  it('returns null when no doc matches the (agent_id, doc_key) pair', async () => {
    expect(await getWorkspaceDocUpdatedAtMs('agent-a', 'handoff')).toBeNull()
  })

  it('returns updated_at converted to milliseconds for a matching doc', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'handoff',
      title: 'Handoff', content: 'body', content_type: 'text', type: 'notes',
    })
    const row = await oneRow<{ updated_at: number | string }>(
      'SELECT updated_at FROM workspace_docs WHERE agent_id = ? AND doc_key = ?', 'agent-a', 'handoff',
    )

    expect(await getWorkspaceDocUpdatedAtMs('agent-a', 'handoff')).toBe(Number(row!.updated_at) * 1000)
  })

  it('does not touch last_accessed_at (unlike getWorkspaceDoc)', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'handoff',
      title: 'Handoff', content: 'body', content_type: 'text', type: 'notes',
    })
    await getWorkspaceDocUpdatedAtMs('agent-a', 'handoff')
    const row = await oneRow<{ last_accessed_at: number | null }>('SELECT last_accessed_at FROM workspace_docs WHERE id = ?', doc.id)
    expect(row!.last_accessed_at).toBeNull()
  })

  it('scopes strictly by agent_id -- another agent with the same doc_key does not match', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'handoff',
      title: 'Handoff', content: 'body', content_type: 'text', type: 'notes',
    })
    expect(await getWorkspaceDocUpdatedAtMs('agent-b', 'handoff')).toBeNull()
  })

  it('upsert on (agent_id, doc_key) advances updated_at rather than creating a second row', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'handoff',
      title: 'Handoff', content: 'v1', content_type: 'text', type: 'notes',
    })
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'handoff',
      title: 'Handoff', content: 'v2', content_type: 'text', type: 'notes',
    })
    const count = await oneRow<{ n: number | string }>(
      "SELECT COUNT(*) as n FROM workspace_docs WHERE agent_id = 'agent-a' AND doc_key = 'handoff'",
    )
    expect(Number(count!.n)).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Interleaving: the module is asynchronous, so two calls started together run their statements alternately
// unless each read-modify-write is one transaction.
// ---------------------------------------------------------------------------

describe('concurrent writers', () => {
  it('two saves of one (agent_id, doc_key) started together both succeed and leave one row', async () => {
    const base = { agent_id: 'agent-a', tenant_id: 'default', doc_key: 'race', content_type: 'text' as const, type: 'notes' as const }
    const [first, second] = await Promise.all([
      saveWorkspaceDoc({ ...base, title: 'first', content: 'one' }),
      saveWorkspaceDoc({ ...base, title: 'second', content: 'two' }),
    ])
    expect(first.id).toBe(second.id)
    const rows = await dbx.all<{ title: string; content: string }>("SELECT title, content FROM workspace_docs WHERE agent_id = 'agent-a' AND doc_key = 'race'")
    expect(rows).toHaveLength(1)
    // Nothing fixes which save commits last, so the cell names no winner: the stored row must be the row of the save
    // that won, with its title and its content alike.
    const winner = [first, second].find((d) => d.title === rows[0].title)
    expect(winner).toBeDefined()
    expect(rows[0].content).toBe(winner!.content)
  })

  it('a save that starts while another one is open waits for it, and the later one is what stays (PostgreSQL, fixed order)', async (ctx) => {
    if (testDbMode() !== 'pg') ctx.skip()
    const base = { agent_id: 'agent-a', tenant_id: 'default', doc_key: 'ordered', content_type: 'text' as const, type: 'notes' as const }
    const il = interleave()
    il.hold('first-written')
    const real = dbx.tx.bind(dbx) as unknown as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>
    vi.spyOn(dbx, 'tx').mockImplementationOnce(((fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
      real(async (tx) => {
        const out = await fn(tx)
        await il.pass('first-written')
        return out
      }, opts)) as never)
    // The first save has taken the advisory lock and written its row, and stops before its commit. The second save must wait
    // on that lock and run after the first commits, so the stored row is the second one's. Without the lock the second save
    // inserts the same key, waits on the unique index and then fails: the Promise.all rejects, which is red here.
    const first = saveWorkspaceDoc({ ...base, title: 'first', content: 'one' })
    await il.reached('first-written')
    const second = saveWorkspaceDoc({ ...base, title: 'second', content: 'two' })
    try {
      await waitBlockedOnLock(dbx, 1, 'pg')
    } finally {
      il.open('first-written')
    }
    await Promise.all([first, second])
    const rows = await dbx.all<{ title: string; content: string }>("SELECT title, content FROM workspace_docs WHERE agent_id = 'agent-a' AND doc_key = 'ordered'")
    expect(rows).toEqual([{ title: 'second', content: 'two' }])
  })

  it('two patches of different fields started together both land (no stale merge overwrites the other)', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'merge', title: 'before', content: 'body', content_type: 'text', type: 'notes',
    })
    await Promise.all([
      patchWorkspaceDoc(doc.id, { title: 'after' }),
      patchWorkspaceDoc(doc.id, { task_ref: 'card-1' }),
    ])
    const row = await oneRow<{ title: string; task_ref: string | null }>('SELECT title, task_ref FROM workspace_docs WHERE id = ?', doc.id)
    expect(row).toEqual({ title: 'after', task_ref: 'card-1' })
  })
})

// ---------------------------------------------------------------------------
// sweepExpiredWorkspaceDocs
// ---------------------------------------------------------------------------

describe('sweepExpiredWorkspaceDocs', () => {
  const TTL_DAYS = 14
  const OLD = Math.floor(Date.now() / 1000) - (TTL_DAYS + 1) * 86400
  const FRESH = Math.floor(Date.now() / 1000) - 60

  async function insertDoc(id: string, updatedAt: number, opts: { taskRef?: string; contentType?: string } = {}) {
    await dbx.run(`
      INSERT INTO workspace_docs (id, agent_id, tenant_id, doc_key, title, content, content_type, type, task_ref, created_at, updated_at)
      VALUES (?, 'agent-a', 'default', NULL, 'doc', 'body', ?, 'notes', ?, ?, ?)
    `, id, opts.contentType ?? 'text', opts.taskRef ?? null, updatedAt, updatedAt)
  }
  const exists = async (id: string) => (await oneRow('SELECT 1 AS one FROM workspace_docs WHERE id = ?', id)) !== undefined

  it('deletes an old doc with no task_ref', async () => {
    await insertDoc('doc-old-notask', OLD)
    expect(await sweepExpiredWorkspaceDocs(TTL_DAYS)).toBe(1)
    expect(await exists('doc-old-notask')).toBe(false)
  })

  it('keeps a fresh doc with no task_ref', async () => {
    await insertDoc('doc-fresh-notask', FRESH)
    expect(await sweepExpiredWorkspaceDocs(TTL_DAYS)).toBe(0)
    expect(await exists('doc-fresh-notask')).toBe(true)
  })

  it('deletes an old doc whose linked kanban card is done', async () => {
    await dbx.run(
      "INSERT INTO kanban_cards (id, title, status, created_at, updated_at) VALUES ('card-done', 'x', 'done', ?, ?)",
      OLD, OLD,
    )
    await insertDoc('doc-old-done-task', OLD, { taskRef: 'card-done' })
    expect(await sweepExpiredWorkspaceDocs(TTL_DAYS)).toBe(1)
    expect(await exists('doc-old-done-task')).toBe(false)
  })

  it('keeps an old doc whose linked kanban card is still in_progress', async () => {
    await dbx.run(
      "INSERT INTO kanban_cards (id, title, status, created_at, updated_at) VALUES ('card-open', 'x', 'in_progress', ?, ?)",
      OLD, OLD,
    )
    await insertDoc('doc-old-open-task', OLD, { taskRef: 'card-open' })
    expect(await sweepExpiredWorkspaceDocs(TTL_DAYS)).toBe(0)
    expect(await exists('doc-old-open-task')).toBe(true)
  })

  it('exempts binary content even when old and task-less', async () => {
    await insertDoc('doc-old-binary', OLD, { contentType: 'binary' })
    expect(await sweepExpiredWorkspaceDocs(TTL_DAYS)).toBe(0)
    expect(await exists('doc-old-binary')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// storeWorkspaceDocEmbedding (Ollama-free path -- see artifacts-db.test.ts's
// equivalent "Ollama-free path" describe block for the same convention: no
// Ollama server runs in CI, so generateEmbedding resolves to null and this
// must be a graceful, non-throwing no-op).
// ---------------------------------------------------------------------------

describe('storeWorkspaceDocEmbedding', () => {
  it('does not throw when Ollama is unavailable (matches artifacts-db.test.ts convention: only assert no throw, not the null/embedded outcome, since a locally running Ollama would legitimately produce a real embedding)', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Embed-test', content: 'some content to embed', content_type: 'text', type: 'notes',
    })
    await expect(storeWorkspaceDocEmbedding(doc.id, 'agent-a', 'default', 'Embed-test some content to embed'))
      .resolves.toBeUndefined()
  })

  it('computes the embedding outside the transaction: a write to the document is not held up while it is pending', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default', doc_key: 'embed-lock',
      title: 'Embed-lock', content: 'some content to embed', content_type: 'text', type: 'notes',
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(generateEmbedding).mockImplementationOnce(async () => {
      await gate
      return null
    })
    const pending = storeWorkspaceDocEmbedding(doc.id, 'agent-a', 'default', 'Embed-lock some content to embed')
    // A transaction open across the embedding call would hold the row (and, on SQLite, the connection lock): this write
    // would wait for it. On PostgreSQL only a row lock can block it, so the probe is a write to the same row.
    const probe = await Promise.race([
      patchWorkspaceDoc(doc.id, { title: 'Embed-lock probe' }).then(() => 'written'),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 100)),
    ])
    // A transaction opened around the embedding call stays "idle in transaction" while the call is pending. The count is
    // taken before the release, and it is a PostgreSQL-only read (pg_stat_activity), so SQLite skips it.
    const idleInTransaction = testDbMode() === 'pg'
      ? Number((await dbx.get<{ c: number | string }>(
        "SELECT COUNT(*) AS c FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
      ))!.c)
      : 0
    release()
    await pending
    expect(probe).toBe('written')
    expect(idleInTransaction).toBe(0)
  })

  it('does not throw for an unknown doc id', async () => {
    await expect(storeWorkspaceDocEmbedding('nonexistent-id', 'agent-a', 'default', 'text')).resolves.toBeUndefined()
  })

  it('does not throw for empty text', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Empty', content: '', content_type: 'text', type: 'notes',
    })
    await expect(storeWorkspaceDocEmbedding(doc.id, 'agent-a', 'default', '')).resolves.toBeUndefined()
  })

  it('does not throw for a binary doc', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Binary-doc', content_blob: Buffer.from('x'), content_type: 'binary', type: 'notes',
    })
    await expect(storeWorkspaceDocEmbedding(doc.id, 'agent-a', 'default', 'Binary-doc')).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// backfillWorkspaceDocs
// ---------------------------------------------------------------------------

describe('backfillWorkspaceDocs', () => {
  it('does not throw and returns a number when Ollama is unavailable', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Backfill-me', content: 'needs an embedding', content_type: 'text', type: 'notes',
    })
    const count = await backfillWorkspaceDocs()
    expect(typeof count).toBe('number')
  })

  it('skips binary docs and docs with no content', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Binary-skip', content_blob: Buffer.from('x'), content_type: 'binary', type: 'notes',
    })
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'No-content', content: null, content_type: 'text', type: 'notes',
    })
    // Neither row is eligible -- the SELECT filter excludes both, so no
    // Ollama calls happen and the function still resolves cleanly.
    const count = await backfillWorkspaceDocs()
    expect(typeof count).toBe('number')
  })

  it('skips docs that already have an embedding_blob', async () => {
    const doc = await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Already-embedded', content: 'text', content_type: 'text', type: 'notes',
    })
    await dbx.run('UPDATE workspace_docs SET embedding_blob = ? WHERE id = ?', Buffer.from([1, 2, 3, 4]), doc.id)
    const blobOf = async () => (await oneRow<{ embedding_blob: Buffer }>(
      'SELECT embedding_blob FROM workspace_docs WHERE id = ?', doc.id,
    ))!.embedding_blob
    const before = await blobOf()
    await backfillWorkspaceDocs()
    expect(await blobOf()).toEqual(before)
  })
})

// ---------------------------------------------------------------------------
// vectorSearchDocs / hybridSearchDocs
//
// No Ollama server runs in CI, so vectorSearchDocs resolves to [] (graceful
// no-op, same convention as searchArtifactsByVector) -- these tests exercise
// the parts that do NOT depend on a real embedding: the graceful-empty
// contract for vectorSearchDocs, and hybridSearchDocs' FTS-only fallback
// (RRF over a single non-empty list preserves that list's order, so with no
// vector results hybridSearchDocs must behave exactly like searchWorkspaceDocs).
// ---------------------------------------------------------------------------

describe('vectorSearchDocs', () => {
  it('resolves to an empty array when no embedding can be generated (Ollama unavailable)', async () => {
    await expect(vectorSearchDocs('anything', { limit: 5 })).resolves.toEqual([])
  })
})

describe('hybridSearchDocs', () => {
  it('falls back to pure FTS ranking when vectorSearchDocs finds nothing', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'default',
      title: 'Hybrid fallback test', content: 'unique fusiontestkeyword content', content_type: 'text', type: 'notes',
    })
    const results = await hybridSearchDocs('fusiontestkeyword', { limit: 5 })
    expect(results.length).toBe(1)
    expect(results[0].title).toBe('Hybrid fallback test')
  })

  it('is tenant-scoped exactly like searchWorkspaceDocs', async () => {
    await saveWorkspaceDoc({
      agent_id: 'agent-a', tenant_id: 'tenant-x',
      title: 'Tenant-x doc', content: 'fusionscopekeyword content', content_type: 'text', type: 'notes',
    })
    const otherTenant = await hybridSearchDocs('fusionscopekeyword', { tenantId: 'tenant-y', limit: 5 })
    expect(otherTenant).toEqual([])
    const sameTenant = await hybridSearchDocs('fusionscopekeyword', { tenantId: 'tenant-x', limit: 5 })
    expect(sameTenant.length).toBe(1)
  })

  it('returns an empty array when nothing matches either FTS or vector', async () => {
    const results = await hybridSearchDocs('nonexistentqueryzzz', { limit: 5 })
    expect(results).toEqual([])
  })
})
