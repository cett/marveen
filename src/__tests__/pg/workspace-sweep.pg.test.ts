// The workspace TTL sweep: against concurrent writers, and what it removes. PostgreSQL only: there is no global
// transaction lock, so two transactions really run at the same time. The interleaving is forced, not timed: a trigger
// parks a transaction on an advisory lock the test holds, and the test releases it once the other side is seen waiting.
// Every cell runs as the admin role and as the dashboard's app role.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPgDbx } from '../../db/pg/index.js'
import { useDbxBackend as setBackend } from '../../db/facade.js'
import {
  deleteWorkspaceDoc, patchWorkspaceDoc, saveWorkspaceDoc, storeWorkspaceDocEmbedding, sweepExpiredWorkspaceDocs,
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

describe.each(['admin', 'app'] as const)('workspace sweep on PostgreSQL (%s role)', (role) => {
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
    await db.pool.query('DELETE FROM workspace_docs')
    await db.pool.query('DELETE FROM kanban_cards')
  })

  const docRows = async (id: string): Promise<number> =>
    Number((await db.pool.query('SELECT count(*)::int AS n FROM workspace_docs WHERE id = $1', [id])).rows[0]?.n)
  const vecRows = async (id: string): Promise<number> =>
    Number((await db.pool.query('SELECT count(*)::int AS n FROM workspace_doc_embeddings WHERE doc_id = $1', [id])).rows[0]?.n)
  const storedVec = async (id: string): Promise<number | undefined> =>
    (await db.pool.query('SELECT (embedding::real[]::double precision[])[1] AS v FROM workspace_doc_embeddings WHERE doc_id = $1', [id])).rows[0]?.v as number | undefined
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
      expect(await storedVec(id)).toBe(blob(2).readFloatLE(0))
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

  describe('a delete that runs while a writer does', () => {
    // The delete is parked where the embedding goes, the writer starts and has to wait; neither may be rejected.
    async function writeDuringDelete<T>(id: string, write: () => Promise<T>): Promise<T> {
      return holding(HOLD_EMBEDDING_DELETE, async (release) => {
        const deleting = deleteWorkspaceDoc(id)
        await waiting(1)
        const writing = write()
        await waiting(2)
        await release()
        const [d, w] = await Promise.allSettled([deleting, writing])
        expect([d.status, w.status]).toEqual(['fulfilled', 'fulfilled'])
        expect([await docRows(id), await vecRows(id)]).toEqual([0, 0])
        return (w as PromiseFulfilledResult<T>).value
      })
    }

    it('a patch with an embedding waits for the delete and finds nothing', async () => {
      const id = await expired()
      expect(await writeDuringDelete(id, () => patchWorkspaceDoc(id, { title: 'x', embedding_blob: blob(2) }))).toBeNull()
    })

    it('the embedding store waits for the delete and leaves nothing behind', async () => {
      const id = await expired()
      vi.mocked(generateEmbedding).mockResolvedValueOnce(vec(3))
      await writeDuringDelete(id, () => storeWorkspaceDocEmbedding(id, base.agent_id, base.tenant_id, 'some text'))
    })

    // A save by key reads the row first: the read must wait for the delete, or the UPDATE that follows finds nothing.
    it.each([
      ['a delete', (id: string): Promise<unknown> => deleteWorkspaceDoc(id)],
      ['the sweep', (): Promise<unknown> => sweepExpiredWorkspaceDocs(30)],
    ])('a save under the key of a document %s is removing stores it as a new one, with its embedding', async (_name, remove) => {
      const id = await expired()
      const saved = await holding(HOLD_EMBEDDING_DELETE, async (release) => {
        const removing = remove(id)
        await waiting(1)
        const saving = saveWorkspaceDoc({ ...base, doc_key: 'k', title: 'again', content: 'new', embedding_blob: blob(2) })
        await waiting(2)
        await release()
        const [r, s] = await Promise.allSettled([removing, saving])
        expect([r.status, s.status]).toEqual(['fulfilled', 'fulfilled'])
        return (s as PromiseFulfilledResult<Awaited<typeof saving>>).value
      })
      expect(saved.id).not.toBe(id)
      expect([await docRows(id), await docRows(saved.id), await vecRows(saved.id)]).toEqual([0, 1, 1])
      expect(await storedVec(saved.id)).toBe(blob(2).readFloatLE(0))
    })

    // The other order: the writer holds the document first, the delete comes second.
    it('a delete that starts during a patch with an embedding removes the patched document', async () => {
      const id = await expired()
      await holding(HOLD_WRITE, async (release) => {
        const writing = patchWorkspaceDoc(id, { title: 'held', embedding_blob: blob(2) })
        await waiting(1)
        const deleting = deleteWorkspaceDoc(id)
        await waiting(2)
        await release()
        const [w, d] = await Promise.allSettled([writing, deleting])
        expect([w.status, d.status]).toEqual(['fulfilled', 'fulfilled'])
      })
      expect([await docRows(id), await vecRows(id)]).toEqual([0, 0])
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
})
