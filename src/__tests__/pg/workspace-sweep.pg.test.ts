// The workspace TTL sweep against concurrent writers, and the embedding that save / patch / delete / sweep leave next to
// the document. PostgreSQL only: there is no global transaction lock, so two transactions really run at the same time.
// The interleaving is forced, not timed: a trigger parks a transaction on an advisory lock the test holds, and the test
// releases it once the other side is seen waiting. Every cell runs as the admin role and as the dashboard's app role.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import {
  backfillWorkspaceDocs, deleteWorkspaceDoc, patchWorkspaceDoc, saveWorkspaceDoc, storeWorkspaceDocEmbedding,
  sweepExpiredWorkspaceDocs,
} from '../../db/workspace.js'
import { EMBEDDING_DIM, floatsToBlob, generateEmbedding } from '../../db/vector.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { withDefaultSystemContext } from '../helpers/pg-app-role.js'

vi.mock('../../db/vector.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../db/vector.js')>()
  return { ...orig, generateEmbedding: vi.fn(() => Promise.resolve(null)) }
})

/** Advisory lock keys (two-int form, so they cannot meet the module's own document locks). */
const GATE_CLASS = 424242
const HOLD_WRITE = 1
const HOLD_EMBEDDING_DELETE = 2

const vec = (seed: number): number[] => Array.from({ length: EMBEDDING_DIM }, (_, i) => Math.sin(seed * 1000 + i) * 0.5)
const blob = (seed: number): Buffer => floatsToBlob(vec(seed))
const base = { agent_id: 'agent-a', tenant_id: 'default', content_type: 'text' as const, type: 'notes' as const }

describe.each(['admin', 'app'] as const)('workspace sweep and embeddings on PostgreSQL (%s role)', (role) => {
  let db: PgTestDb

  beforeAll(async () => {
    db = await createPgTestDb()
    setBackend(createPgDbx(role === 'app' ? (withDefaultSystemContext(db.appPool) as typeof db.appPool) : db.pool), 'pg')
    await db.pool.query(`
      CREATE FUNCTION public.test_hold() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${GATE_CLASS}, TG_ARGV[0]::int);
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
      END $$`)
    await db.pool.query(`CREATE TRIGGER hold_write AFTER UPDATE ON workspace_docs FOR EACH ROW
      WHEN (NEW.title = 'held') EXECUTE FUNCTION public.test_hold('${HOLD_WRITE}')`)
    await db.pool.query(`CREATE TRIGGER hold_embedding_delete BEFORE DELETE ON workspace_doc_embeddings FOR EACH ROW
      EXECUTE FUNCTION public.test_hold('${HOLD_EMBEDDING_DELETE}')`)
  })

  afterAll(async () => {
    setBackend(null)
    if (db) await db.close()
  })

  beforeEach(async () => {
    vi.mocked(generateEmbedding).mockReset()
    vi.mocked(generateEmbedding).mockResolvedValue(null as never)
    await db.pool.query('DELETE FROM workspace_docs')
    await db.pool.query('DELETE FROM kanban_cards')
  })

  const docRows = async (id: string): Promise<number> =>
    Number((await db.pool.query('SELECT count(*)::int AS n FROM workspace_docs WHERE id = $1', [id])).rows[0]?.n)
  const vecRows = async (id: string): Promise<number> =>
    Number((await db.pool.query('SELECT count(*)::int AS n FROM workspace_doc_embeddings WHERE doc_id = $1', [id])).rows[0]?.n)
  const storedVec = async (id: string): Promise<number | undefined> =>
    (await db.pool.query('SELECT (embedding::real[]::double precision[])[1] AS v FROM workspace_doc_embeddings WHERE doc_id = $1', [id])).rows[0]?.v as number | undefined
  const firstValue = (seed: number): number => blob(seed).readFloatLE(0)
  const age = async (id: string, days: number): Promise<void> => {
    await db.pool.query('UPDATE workspace_docs SET updated_at = $1 WHERE id = $2', [Math.floor(Date.now() / 1000) - days * 86400, id])
  }
  /** An expired document with an embedding. */
  const expired = async (key = 'k'): Promise<string> => {
    const doc = await saveWorkspaceDoc({ ...base, doc_key: key, title: 't', content: 'c', embedding_blob: blob(1) })
    await age(doc.id, 60)
    return doc.id
  }

  const lockWaiters = async (): Promise<number> =>
    Number((await db.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0]?.n)

  /** Resolves once `n` sessions of this database wait for a lock. */
  async function waiting(n: number): Promise<void> {
    await vi.waitFor(async () => { expect(await lockWaiters()).toBeGreaterThanOrEqual(n) }, { timeout: 10_000, interval: 20 })
  }

  /** Holds the gate `key` while `body` runs; `release` opens it. It is opened in every case when the body is over. */
  async function holding<T>(key: number, body: (release: () => Promise<void>) => Promise<T>): Promise<T> {
    const client = await db.ownerPool.connect()
    let held = true
    await client.query('SELECT pg_advisory_lock($1, $2)', [GATE_CLASS, key])
    const release = async (): Promise<void> => {
      if (!held) return
      held = false
      await client.query('SELECT pg_advisory_unlock($1, $2)', [GATE_CLASS, key])
    }
    try {
      return await body(release)
    } finally {
      await release()
      client.release()
    }
  }

  describe('a save that runs while the sweep does', () => {
    // The writer holds the row of an expired document, uncommitted; the sweep starts and has to wait for it.
    async function sweepDuringWrite<T>(write: () => Promise<T>): Promise<{ written: T; swept: number }> {
      return holding(HOLD_WRITE, async (release) => {
        const writing = write()
        await waiting(1)
        const sweeping = sweepExpiredWorkspaceDocs(30)
        await waiting(2)
        await release()
        const [w, s] = await Promise.allSettled([writing, sweeping])
        expect([w.status, s.status]).toEqual(['fulfilled', 'fulfilled'])
        return { written: (w as PromiseFulfilledResult<T>).value, swept: (s as PromiseFulfilledResult<number>).value }
      })
    }

    it('a patched document is kept, with its embedding', async () => {
      const id = await expired()
      const { written, swept } = await sweepDuringWrite(() => patchWorkspaceDoc(id, { title: 'held' }))
      expect(written?.title).toBe('held')
      expect(swept).toBe(0)
      expect(await docRows(id)).toBe(1)
      expect(await vecRows(id)).toBe(1)
    })

    it('a document saved again under its key is kept, with its embedding', async () => {
      const id = await expired()
      const { written, swept } = await sweepDuringWrite(() => saveWorkspaceDoc({ ...base, doc_key: 'k', title: 'held', content: 'new' }))
      expect(written.id).toBe(id)
      expect(swept).toBe(0)
      expect(await docRows(id)).toBe(1)
      expect(await vecRows(id)).toBe(1)
    })

    it('a save that brings a new embedding keeps the document and stores the new vector', async () => {
      const id = await expired()
      const { swept } = await sweepDuringWrite(() => saveWorkspaceDoc({ ...base, doc_key: 'k', title: 'held', content: 'new', embedding_blob: blob(2) }))
      expect(swept).toBe(0)
      expect(await docRows(id)).toBe(1)
      expect(await storedVec(id)).toBe(firstValue(2))
    })

    it('only the document being written is spared: another expired one goes in the same sweep', async () => {
      const id = await expired('k')
      const other = await expired('other')
      const { swept } = await sweepDuringWrite(() => patchWorkspaceDoc(id, { title: 'held' }))
      expect(swept).toBe(1)
      expect(await docRows(id)).toBe(1)
      expect(await docRows(other)).toBe(0)
      expect(await vecRows(other)).toBe(0)
    })

    it('a save that starts while the sweep is removing the embedding never leaves a document without it', async () => {
      const id = await expired()
      const { patched, swept } = await holding(HOLD_EMBEDDING_DELETE, async (release) => {
        const sweeping = sweepExpiredWorkspaceDocs(30)
        await waiting(1)
        let settled = false
        const patching = patchWorkspaceDoc(id, { title: 'fresh' }).finally(() => { settled = true })
        // the patch either commits at once (the sweep holds no row lock) or waits for the row the sweep deletes
        await vi.waitFor(async () => {
          const waiters = await lockWaiters()
          expect(settled || waiters >= 2).toBe(true)
        }, { timeout: 10_000, interval: 20 })
        await release()
        return { patched: await patching, swept: await sweeping }
      })
      // a save that reported a document must still have it, and a document that exists keeps its embedding
      expect(await docRows(id)).toBe(patched ? 1 : 0)
      expect(await vecRows(id)).toBe(await docRows(id))
      expect(swept).toBe(patched ? 0 : 1)
    })
  })

  describe('what the sweep removes', () => {
    it('expired documents without a card or with a done card, with their embeddings; nothing else', async () => {
      await db.pool.query(`INSERT INTO kanban_cards (id, title, status, created_at, updated_at) VALUES
        ('card-done', 't', 'done', 1, 1), ('card-open', 't', 'in_progress', 1, 1)`)
      const make = async (key: string, over: Partial<Parameters<typeof saveWorkspaceDoc>[0]>, days: number): Promise<string> => {
        const doc = await saveWorkspaceDoc({ ...base, doc_key: key, title: 't', content: 'c', embedding_blob: blob(1), ...over })
        await age(doc.id, days)
        return doc.id
      }
      const gone = [await make('no-card', {}, 60), await make('done', { task_ref: 'card-done' }, 60)]
      const kept = [
        await make('open', { task_ref: 'card-open' }, 60),
        await make('unknown-card', { task_ref: 'card-missing' }, 60),
        await make('fresh', {}, 1),
      ]
      const binary = await make('binary', { content_type: 'binary', content: null }, 60)
      expect(await sweepExpiredWorkspaceDocs(30)).toBe(gone.length)
      for (const id of gone) expect([await docRows(id), await vecRows(id)]).toEqual([0, 0])
      for (const id of kept) expect([await docRows(id), await vecRows(id)]).toEqual([1, 1])
      expect(await docRows(binary)).toBe(1)
      expect(await sweepExpiredWorkspaceDocs(30)).toBe(0)
    })
  })

  describe('the embedding follows save / patch / delete', () => {
    it('an insert writes it, a second save of the key keeps one row with the new vector', async () => {
      const a = await saveWorkspaceDoc({ ...base, doc_key: 'k', title: 't', content: 'c', embedding_blob: blob(1) })
      expect(await storedVec(a.id)).toBe(firstValue(1))
      const b = await saveWorkspaceDoc({ ...base, doc_key: 'k', title: 't2', content: 'c2', embedding_blob: blob(2) })
      expect(b.id).toBe(a.id)
      expect(await vecRows(a.id)).toBe(1)
      expect(await storedVec(a.id)).toBe(firstValue(2))
    })

    it('a patch with an embedding writes it, a delete removes it', async () => {
      const a = await saveWorkspaceDoc({ ...base, doc_key: 'k', title: 't', content: 'c' })
      expect(await vecRows(a.id)).toBe(0)
      await patchWorkspaceDoc(a.id, { title: 'x', embedding_blob: blob(1) })
      expect(await storedVec(a.id)).toBe(firstValue(1))
      await deleteWorkspaceDoc(a.id)
      expect([await docRows(a.id), await vecRows(a.id)]).toEqual([0, 0])
    })

    it('a wrong-length vector fails neither the save nor the patch and leaves the previous embedding', async () => {
      const short = floatsToBlob([1, 2, 3])
      const a = await saveWorkspaceDoc({ ...base, doc_key: 'k', title: 'before', content: 'c', embedding_blob: blob(1) })
      const saved = await saveWorkspaceDoc({ ...base, doc_key: 'k', title: 'saved', content: 'c2', embedding_blob: short })
      expect(saved.title).toBe('saved')
      expect(await storedVec(a.id)).toBe(firstValue(1))
      const patched = await patchWorkspaceDoc(a.id, { title: 'patched', embedding_blob: short })
      expect(patched?.title).toBe('patched')
      expect(await storedVec(a.id)).toBe(firstValue(1))
    })

    // deleteWorkspaceDoc removes the embedding before the row, the writers lock the row first: on PostgreSQL the two can
    // deadlock and the server rejects one of them. That is not what this cell is about, so a deadlock is the one
    // rejection it accepts. In every outcome no embedding is left without its document.
    async function together(id: string, writer: () => Promise<unknown>, deleteFirst: boolean): Promise<void> {
      const del = (): Promise<unknown> => deleteWorkspaceDoc(id)
      const results = await Promise.allSettled(deleteFirst ? [del(), writer()] : [writer(), del()])
      for (const r of results) if (r.status === 'rejected') expect(String(r.reason)).toMatch(/deadlock detected/)
      if (results.every((r) => r.status === 'fulfilled')) expect(await docRows(id)).toBe(0)
      expect(await vecRows(id)).toBeLessThanOrEqual(await docRows(id))
    }

    it('a delete started together with a patch or with the embedding store leaves no orphan embedding', async () => {
      for (const deleteFirst of [true, false]) {
        const a = await saveWorkspaceDoc({ ...base, doc_key: `p-${deleteFirst}`, title: 't', content: 'c', embedding_blob: blob(1) })
        await together(a.id, () => patchWorkspaceDoc(a.id, { title: 'x', embedding_blob: blob(2) }), deleteFirst)

        const b = await saveWorkspaceDoc({ ...base, doc_key: `s-${deleteFirst}`, title: 't', content: 'c' })
        vi.mocked(generateEmbedding).mockResolvedValueOnce(vec(3))
        await together(b.id, () => storeWorkspaceDocEmbedding(b.id, base.agent_id, base.tenant_id, 'some text'), deleteFirst)
      }
    })

    it('the backfill holds no transaction while the embedding call is pending', async () => {
      await saveWorkspaceDoc({ ...base, doc_key: 'bf', title: 't', content: 'text to embed' })
      let release!: () => void
      const pendingCall = new Promise<void>((r) => { release = r })
      vi.mocked(generateEmbedding).mockImplementationOnce(async () => { await pendingCall; return null as never })
      const backfill = backfillWorkspaceDocs()
      await vi.waitFor(() => { expect(vi.mocked(generateEmbedding)).toHaveBeenCalled() })
      const open = await db.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")
      release()
      await backfill
      expect(Number(open.rows[0]?.n)).toBe(0)
    })
  })
})
