// The read paths and the multi-statement writes of the vector and memory modules after the facade conversion, on
// PostgreSQL. Real database; the one stub is the embedding endpoint
// (fetch). Written for the survivors of the per-await mutation sweep: each test fails when the await of the statement it
// names is dropped. The cells that inject a failure with a trigger are per engine: SQLite RAISE(ABORT), PostgreSQL a
// RAISE EXCEPTION trigger function; both prove the same product behaviour (a failed write leaves nothing behind).
import { describe, it, expect, vi, afterEach } from 'vitest'
import { useTestDb, testDbMode, testDdl } from './helpers/with-test-db.js'
import {
  searchMemories, getAgentMemories, countAgentMemories, searchAgentMemories, getMemoryStats, updateMemory,
  hybridSearch, runLinkMaintenance, searchArtifactsByVector, clearMemoryCache, insertImportSource, touchMemory,
  searchMemoriesLike, searchMemoriesLikeForAgent, likeContains, dbx,
  touchMemoriesAccessed, decayMemories, createArtifact, storeArtifactEmbedding, syncVecMemoryEmbeddingUpdate,
} from '../db.js'
import { vecExtensionLoaded } from '../db/connection.js'
import { interleave, waitBlockedOnLock, type Interleave } from './helpers/interleave.js'

useTestDb()
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); clearMemoryCache() })

const DIM = 768
function embedding(tilt: number): number[] {
  const v = new Array<number>(DIM).fill(0)
  v[0] = 1
  v[1] = tilt
  return v
}
const blobOf = (floats: number[]): Buffer => Buffer.from(new Float32Array(floats).buffer)

/** The embedding endpoint answers the same vector for every text. */
function stubEmbeddings(floats: number[]): void {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ embedding: floats }) })))
}

async function addMemory(content: string, o: { agent?: string; category?: string; tenant?: string; chat?: string; keywords?: string } = {}): Promise<number> {
  const now = Math.floor(Date.now() / 1000)
  const row = await dbx.get<{ id: number }>(
    `INSERT INTO memories (chat_id, content, sector, salience, category, agent_id, auto_generated, created_at, accessed_at, updated_at, tenant_id, keywords)
     VALUES (?, ?, 'semantic', 1, ?, ?, 0, ?, ?, ?, ?, ?) RETURNING id`,
    o.chat ?? 'chat-1', content, o.category ?? 'warm', o.agent ?? 'agent-r', now, now, now, o.tenant ?? 'default', o.keywords ?? null,
  )
  return Number(row!.id)
}

const memoryExists = async (id: number): Promise<boolean> =>
  (await dbx.get('SELECT 1 AS one FROM memories WHERE id = ?', id)) !== undefined

/** The vector entry of a memory: the vec0 row on SQLite, the side row on PostgreSQL. */
async function vecCount(id: number): Promise<number> {
  const sql = testDbMode() === 'pg'
    ? 'SELECT COUNT(*) AS n FROM memory_embeddings WHERE memory_id = ?'
    : 'SELECT COUNT(*) AS n FROM vec_memories WHERE memory_id = ?'
  const row = await dbx.get<{ n: number | string }>(sql, testDbMode() === 'pg' ? id : BigInt(id))
  return Number(row!.n)
}

/** The second component of the stored vector of a memory (the tilt the embedding() helper sets). */
async function vecTilt(id: number): Promise<number> {
  if (testDbMode() === 'pg') {
    const row = await dbx.get<{ e: string }>('SELECT embedding::text AS e FROM memory_embeddings WHERE memory_id = ?', id)
    return (JSON.parse(row!.e) as number[])[1]
  }
  const row = await dbx.get<{ embedding: Buffer }>('SELECT embedding FROM vec_memories WHERE memory_id = ?', BigInt(id))
  return new Float32Array(Uint8Array.from(row!.embedding).buffer)[1]
}

/**
 * Makes every UPDATE (or DELETE) of one table fail with a message. SQLite: a RAISE(ABORT) trigger; PostgreSQL: a
 * trigger function that raises an exception. Both abort the statement, so the surrounding transaction rolls back.
 */
async function blockWrites(table: string, op: 'UPDATE' | 'DELETE', name: string): Promise<void> {
  if (testDbMode() === 'pg') {
    await testDdl(dbx, `CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$`)
    await testDdl(dbx, `CREATE TRIGGER ${name} BEFORE ${op} ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}_fn()`)
    return
  }
  await testDdl(dbx, `CREATE TRIGGER ${name} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT, 'blocked'); END`)
}

/**
 * Parks the first updateMemory transaction at its UPDATE statement: after its reads and its version record, with the row
 * as the first read left it. The point is held by the test (`il.hold('first-edit')`).
 */
function parkFirstEdit(il: Interleave): { mockRestore(): void } {
  const real = dbx.tx.bind(dbx) as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>
  let parked = false
  return vi.spyOn(dbx, 'tx').mockImplementation(((fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
    real((tx) => {
      const target = tx as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
      const wrapped = new Proxy(target, {
        get(obj, key) {
          if (key === 'get' || key === 'run' || key === 'all') {
            return async (sql: string, ...params: unknown[]) => {
              if (!parked && /^UPDATE memories SET /.test(sql)) {
                parked = true
                await il.pass('first-edit')
              }
              return Reflect.apply(obj[key], obj, [sql, ...params])
            }
          }
          const value = Reflect.get(obj, key, obj)
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(obj) : value
        },
      })
      return fn(wrapped)
    }, opts)) as never)
}

/**
 * Resolves once the second edit has finished or is blocked on a row lock (PostgreSQL), so the first edit can go on at a
 * known point. A condition on the database state, not a sleep: it polls pg_stat_activity for a lock waiter, and it stops
 * as soon as the second edit settles. SQLite: the second edit queues in the connection lock; nothing to wait for.
 */
async function untilSecondEditFinishesOrBlocks(second: Promise<unknown>): Promise<void> {
  if (testDbMode() !== 'pg') return
  let finished = false
  void second.then(() => { finished = true }, () => { finished = true })
  const deadline = Date.now() + 10_000
  for (;;) {
    if (finished) return
    const row = await dbx.get<{ c: number | string }>(
      "SELECT COUNT(*) AS c FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    )
    if (Number(row?.c ?? 0) >= 1) return
    if (Date.now() > deadline) throw new Error('neither edit finished nor blocked within 10 s')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('the memory listings and searches', () => {
  it('searchMemories finds the matching memory of the chat and keeps other chats and tenants out', async () => {
    const mine = await addMemory('the zebra crossing is closed')
    await addMemory('the zebra is elsewhere', { chat: 'chat-2' })
    const acme = await addMemory('the zebra of another tenant', { tenant: 'acme' })
    // no tenant given: the other tenant's row is found too (the chat filter is what keeps chat-2 out)
    expect((await searchMemories('zebra', 'chat-1')).map((m) => m.id).sort()).toEqual([mine, acme].sort())
    expect((await searchMemories('zebra', 'chat-1', 3, 'default')).map((m) => m.id)).toEqual([mine])
  })

  it('getAgentMemories lists the agent\'s and the shared rows, narrowed by category and tenant', async () => {
    const a1 = await addMemory('a1', { category: 'warm' })
    const a2 = await addMemory('a2', { category: 'hot' })
    const sh = await addMemory('sh', { agent: 'agent-other', category: 'shared' })
    await addMemory('foreign', { agent: 'agent-other', category: 'warm' })
    const t = await addMemory('tenant row', { tenant: 'acme' })
    expect((await getAgentMemories('agent-r', 20)).map((m) => m.id).sort()).toEqual([a1, a2, sh, t].sort())
    expect((await getAgentMemories('agent-r', 20, 'hot')).map((m) => m.id)).toEqual([a2])
    expect((await getAgentMemories('agent-r', 20, undefined, 'default')).map((m) => m.id).sort()).toEqual([a1, a2, sh].sort())
    expect((await getAgentMemories('agent-r', 20, 'warm', 'acme')).map((m) => m.id)).toEqual([t])
  })

  it('countAgentMemories counts the same rows, with and without a category', async () => {
    await addMemory('a1', { category: 'warm' })
    await addMemory('a2', { category: 'hot' })
    await addMemory('sh', { agent: 'agent-other', category: 'shared' })
    expect(await countAgentMemories('agent-r')).toBe(3)
    expect(await countAgentMemories('agent-r', 'hot')).toBe(1)
    expect(await countAgentMemories('agent-r', 'shared', 'default')).toBe(1)
  })

  it('searchAgentMemories answers the full-text hits of the agent and the shared tier', async () => {
    const own = await addMemory('quartz geode inventory')
    const shared = await addMemory('quartz in the shared pool', { agent: 'agent-other', category: 'shared' })
    await addMemory('quartz of a stranger', { agent: 'agent-other' })
    expect((await searchAgentMemories('agent-r', 'quartz')).map((m) => m.id).sort()).toEqual([own, shared].sort())
  })

  it('getMemoryStats counts rows, embeddings, agents, tiers and the import rows', async () => {
    const a = await addMemory('a', { category: 'warm' })
    await addMemory('b', { agent: 'agent-other', category: 'hot' })
    await dbx.run('UPDATE memories SET embedding_blob = ? WHERE id = ?', blobOf(embedding(0)), a)
    await insertImportSource({
      id: 's1', type: 'local', path: '/docs/s1', label: 's1', intervalHours: 4, enabled: true, now: 100,
      tenantId: 'default', vaultTokenRef: null, confluenceEmail: null, baseUrl: null,
    })
    await dbx.run(
      `INSERT INTO import_memories (id, source_id, file_path, file_name, content_hash, content, last_seen_at, created_at, updated_at)
       VALUES ('i1', 's1', '/docs/i1.md', 'i1.md', 'h-i1', 'text', 1, 1, 1)`,
    )
    expect(await getMemoryStats()).toEqual({
      total: 2, byAgent: { 'agent-r': 1, 'agent-other': 1 }, byTier: { warm: 1, hot: 1 }, withEmbedding: 1, importCount: 1,
    })
  })
})

describe('updateMemory', () => {
  const versions = async (id: number): Promise<string[]> =>
    (await dbx.all<{ content: string }>('SELECT content FROM memory_versions WHERE memory_id = ? ORDER BY id', id)).map((r) => r.content)
  const contentOf = async (id: number): Promise<string> =>
    (await dbx.get<{ content: string }>('SELECT content FROM memories WHERE id = ?', id))!.content

  it('writes one version record of the old content and updates the row', async () => {
    const id = await addMemory('A')
    expect(await updateMemory(id, 'B')).toBe(true)
    expect(await versions(id)).toEqual(['A'])
    expect(await contentOf(id)).toBe('B')
  })

  it('two overlapping edits: the second waits for the first (FOR UPDATE on the first read), and the version records chain', async () => {
    const id = await addMemory('A')
    const il = interleave()
    il.hold('first-edit')
    const spy = parkFirstEdit(il)
    try {
      // the first edit has read 'A' and stops before its UPDATE; the second edit must not read 'A' again while it is open
      const first = updateMemory(id, 'B')
      await il.reached('first-edit')
      const second = updateMemory(id, 'C')
      await untilSecondEditFinishesOrBlocks(second)
      il.open('first-edit')
      expect(await first).toBe(true)
      expect(await second).toBe(true)
    } finally {
      il.open('first-edit')
      spy.mockRestore()
    }
    // the first record keeps the starting content, the second keeps the result of the first edit
    expect(await versions(id)).toEqual(['A', 'B'])
    expect(await contentOf(id)).toBe('C')
  })

  it('a failing update leaves no version record (one transaction)', async () => {
    const id = await addMemory('A')
    await blockWrites('memories', 'UPDATE', 'memory_update_blocked')
    await expect(updateMemory(id, 'B')).rejects.toThrow(/blocked/)
    expect(await versions(id)).toEqual([])
  })

  it('a missing row is false and writes nothing', async () => {
    expect(await updateMemory(99999, 'x')).toBe(false)
    expect(Number((await dbx.get<{ n: number | string }>('SELECT COUNT(*) AS n FROM memory_versions'))!.n)).toBe(0)
  })
})

describe('the writes of touch and decay', () => {
  it('touchMemoriesAccessed moves the access time only, and leaves the salience alone', async () => {
    const id = await addMemory('t')
    await dbx.run('UPDATE memories SET accessed_at = 1, salience = 1 WHERE id = ?', id)
    await touchMemoriesAccessed([id])
    const row = (await dbx.get<{ salience: number; accessed_at: number }>('SELECT salience, accessed_at FROM memories WHERE id = ?', id))!
    expect(Number(row.accessed_at)).toBeGreaterThan(1)
    expect(Number(row.salience)).toBeCloseTo(1)
  })

  it('touchMemory raises the salience and the access time, decay lowers old salience', async () => {
    const id = await addMemory('t')
    await dbx.run('UPDATE memories SET accessed_at = 1, created_at = 1 WHERE id = ?', id)
    await touchMemory(id)
    const row = (await dbx.get<{ salience: number; accessed_at: number }>('SELECT salience, accessed_at FROM memories WHERE id = ?', id))!
    expect(row.salience).toBeCloseTo(1.1)
    expect(Number(row.accessed_at)).toBeGreaterThan(1)
    await decayMemories()
    expect((await dbx.get<{ salience: number }>('SELECT salience FROM memories WHERE id = ?', id))!.salience).toBeCloseTo(1.1 * 0.995)
  })

  // the cap and the floor of the two statements (the CASE form of memory.ts keeps them on both engines)
  it('touchMemory stops at the salience cap of 5: 4.95 + 0.1 is 5, not 5.05', async () => {
    const id = await addMemory('cap')
    await dbx.run('UPDATE memories SET salience = 4.95 WHERE id = ?', id)
    await touchMemory(id)
    expect((await dbx.get<{ salience: number }>('SELECT salience FROM memories WHERE id = ?', id))!.salience).toBeCloseTo(5, 9)
  })

  // 0.005 * 0.995 = 0.004975, below the floor. (0.0101 * 0.995 = 0.01005, which is above it: no floor test there.)
  it('decayMemories stops at the floor of 0.01 for an old memory of salience 0.005', async () => {
    const id = await addMemory('floor')
    await dbx.run('UPDATE memories SET salience = 0.005, created_at = 1 WHERE id = ?', id)
    await decayMemories()
    expect((await dbx.get<{ salience: number }>('SELECT salience FROM memories WHERE id = ?', id))!.salience).toBeCloseTo(0.01, 9)
  })
})

describe('the vector paths', () => {
  it('syncVecMemoryEmbeddingUpdate replaces the entry, and two overlapping calls leave exactly one', async (ctx) => {
    if (!vecExtensionLoaded && testDbMode() === 'sqlite') ctx.skip()
    const id = await addMemory('v')
    await Promise.all([syncVecMemoryEmbeddingUpdate(id, blobOf(embedding(0.1))), syncVecMemoryEmbeddingUpdate(id, blobOf(embedding(0.2)))])
    expect(await vecCount(id)).toBe(1)
    // Either call may commit last: the stored vector is the one of whichever call won, never a blend or a third value.
    const tilt = await vecTilt(id)
    expect([0.1, 0.2].some((t) => Math.abs(tilt - t) < 1e-6)).toBe(true)
    if (testDbMode() === 'pg') {
      // Fixed order (PostgreSQL): the first write stops inside its open transaction after its INSERT, the second write waits
      // on that row and runs after the first commits. The upsert replaces the value, so the second value is the stored one.
      // A plain INSERT (the second fails on the key and the error is logged) or a DO NOTHING keeps the first value: red here.
      const other = await addMemory('v-ordered')
      const il = interleave()
      il.hold('first-written')
      const real = dbx.tx.bind(dbx) as unknown as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>
      vi.spyOn(dbx, 'tx').mockImplementationOnce(((fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
        real(async (tx) => {
          const out = await fn(tx)
          await il.pass('first-written')
          return out
        }, opts)) as never)
      const first = syncVecMemoryEmbeddingUpdate(other, blobOf(embedding(0.1)))
      await il.reached('first-written')
      const second = syncVecMemoryEmbeddingUpdate(other, blobOf(embedding(0.2)))
      try {
        await waitBlockedOnLock(dbx, 1, 'pg')
      } finally {
        il.open('first-written')
      }
      await Promise.all([first, second])
      expect(await vecCount(other)).toBe(1)
      expect(Math.abs((await vecTilt(other)) - 0.2) < 1e-6).toBe(true)
    }
  })

  it('hybridSearch answers a memory that only the ANN index knows (no blob, no full-text hit)', async (ctx) => {
    if (!vecExtensionLoaded && testDbMode() === 'sqlite') ctx.skip()
    const id = await addMemory('unrelated words only')
    await syncVecMemoryEmbeddingUpdate(id, blobOf(embedding(0.1)))
    stubEmbeddings(embedding(0))
    expect((await hybridSearch('agent-r', 'zzzzqueryzzzz', 5)).map((m) => m.id)).toEqual([id])
  })

  it('runLinkMaintenance embeds a memory that has none, indexes it, and reports numeric prune and orphan counts', async (ctx) => {
    if (!vecExtensionLoaded && testDbMode() === 'sqlite') ctx.skip()
    const id = await addMemory('needs an embedding')
    stubEmbeddings(embedding(0.3))
    const result = await runLinkMaintenance()
    expect(result.reembedded).toBe(1)
    expect(result.linksPruned).toBe(0)
    expect(result.orphans).toBe(1)
    const row = (await dbx.get<{ embedding_blob: Buffer }>('SELECT embedding_blob FROM memories WHERE id = ?', id))!
    expect(row.embedding_blob.byteLength).toBe(DIM * 4)
    expect(await vecCount(id)).toBe(1)
  })

  it('searchArtifactsByVector answers the pointer of the artifact the ANN index finds', async (ctx) => {
    if (!vecExtensionLoaded && testDbMode() === 'sqlite') ctx.skip()
    // the artifact is created without an embedding (the endpoint answers nothing), then its title embedding is stored
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve({}) })))
    const created = await createArtifact({ agent_id: 'agent-r', title: 'Quarterly plan', kind: 'text', mime: 'text/plain', content: Buffer.from('a') })
    stubEmbeddings(embedding(0.1))
    await storeArtifactEmbedding(created.id, 'Quarterly plan', '{}')
    stubEmbeddings(embedding(0))
    const found = await searchArtifactsByVector('plan')
    expect(found.map((a) => [a.id, a.title])).toEqual([[created.id, 'Quarterly plan']])
    expect(found[0].score).toBeGreaterThan(0)
  })

  it('the embedding endpoint answer is read: no embedding means FTS only, and nothing is thrown', async () => {
    const id = await addMemory('walrus colony')
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({}) })))
    expect((await hybridSearch('agent-r', 'walrus', 5)).map((m) => m.id)).toEqual([id])
  })
})

describe('the LIKE fallbacks take the user\'s text literally', () => {
  const ids = (rows: { id: number }[]): number[] => rows.map((r) => r.id).sort()

  it('likeContains escapes the wildcards and the escape character', () => {
    expect(likeContains('50%_off\\')).toBe('%50\\%\\_off\\\\%')
    expect(likeContains('plain')).toBe('%plain%')
  })

  it.each([
    ['100%', '100% sure', '100X sure'],
    ['snake_case', 'snake_case name', 'snakeXcase name'],
    ['a\\b', 'path a\\b here', 'path aXb here'],
  ])('a query of %s matches only the memory that contains it, in the LIKE fallbacks (both engines); a failed full-text search falls back to LIKE on SQLite and surfaces its error on PostgreSQL', async (query, hit, miss) => {
    const h = await addMemory(hit)
    await addMemory(miss)
    expect(ids(await searchMemoriesLikeForAgent('agent-r', query, 10))).toEqual([h])
    expect(ids(await searchMemoriesLike(query, 10))).toEqual([h])
    // the full-text query fails (the first statement of the search is refused): SQLite falls back to LIKE and answers
    // the hit; PostgreSQL has no LIKE fallback and surfaces the error (the decision F4: a failed search is not an
    // empty answer)
    const spy = vi.spyOn(dbx, 'all').mockImplementationOnce(() => Promise.reject(new Error('fts failed')))
    try {
      const found = searchAgentMemories('agent-r', query, 10)
      if (testDbMode() === 'sqlite') expect(ids(await found)).toEqual([h])
      else await expect(found).rejects.toThrow(/^fts failed$/)
    } finally {
      spy.mockRestore()
    }
  })

  it('the keywords column is matched literally too', async () => {
    const h = await addMemory('x', { keywords: 'tier_1 100%' })
    await addMemory('y', { keywords: 'tierX1 100' })
    expect(ids(await searchMemoriesLikeForAgent('agent-r', 'tier_1', 10))).toEqual([h])
  })
})
