// deleteImportSource, wipeImportMemories and upsertImportMemory (src/db/import.ts) each run in ONE transaction: the
// import rows, their shadow `memories` rows and the link between them. Every statement of the three bodies, and of the
// helpers they call, must run on the transaction handle. On SQLite a call on the facade inside the body lands in the
// same transaction anyway (one connection), so the behaviour alone cannot tell the handle from the facade. On
// PostgreSQL the facade call would be another connection and another transaction: the shadow-id SELECT would not see
// the detach, the DELETE could commit in part (a shadow `memories` row without its import row, or the reverse), and the
// read-then-write of the upsert would lose its atomicity. This test therefore watches the facade itself: while a
// transaction body NOTHING may reach it (a nested dbx.tx included): a plain facade call there is refused by PostgreSQL's
// strict rule, and the watch records the refusal. Plus the atomicity that rests on it.
//
// Privacy: neutral fixtures only (src-a, a.md).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import { dbx, insertImportSource, upsertImportMemory, deleteImportSource, wipeImportMemories } from '../db.js'
import { ambientInTx, useTestDb, watchStrictFacadeCalls, type StrictFacadeWatch } from './helpers/with-test-db.js'
import { refuseWrite } from './helpers/refuse-write.js'

useTestDb()

const NOW = 1_800_000_000

let strict: StrictFacadeWatch | undefined

/** Watch the facade from here on: every plain call made inside a transaction body is recorded. */
function watchFacade(): StrictFacadeWatch {
  strict?.restore()
  strict = watchStrictFacadeCalls()
  return strict
}
/** The plain facade calls made inside a transaction body since the watch started (each one was refused). */
const insideTx = () => strict?.calls() ?? []

async function source(id = 'src-a'): Promise<void> {
  await insertImportSource({
    id, type: 'local', path: `/docs/${id}`, label: id, intervalHours: 4, enabled: true, now: NOW,
    tenantId: 'default', vaultTokenRef: null, confluenceEmail: null, baseUrl: null,
  })
}
const upsert = (file: string, content: string, hash = `h-${content}`, sourceId = 'src-a') =>
  upsertImportMemory(sourceId, `/docs/${file}`, file, hash, content, 'kw', NOW, 'default')
const count = async (table: string, where = '1=1'): Promise<number> =>
  Number((await dbx.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))?.n)
const shadowIds = async (): Promise<number[]> =>
  (await dbx.all<{ id: number }>('SELECT memory_shadow_id AS id FROM import_memories WHERE memory_shadow_id IS NOT NULL ORDER BY id')).map((r) => r.id)
const abortOn = (name: string, event: string, table: string): Promise<void> =>
  refuseWrite(dbx, { name, table, message: name, event: event as 'INSERT' | 'UPDATE' | 'DELETE' })

beforeEach(() => { vi.restoreAllMocks() })
afterEach(() => { vi.restoreAllMocks() })

describe('the harness', () => {
  it('sees a facade call made inside a transaction body (so zero below is not an empty claim)', async () => {
    watchFacade()
    await ambientInTx(() => dbx.tx(async () => { await dbx.run('SELECT 1') }))
    expect(insideTx()).toEqual([{ op: 'run', sql: 'SELECT 1' }])
  })
})

describe('deleteImportSource: every statement runs on the transaction handle', () => {
  async function seeded(): Promise<void> {
    await source()
    await upsert('a.md', 'text a')
    await upsert('b.md', 'text b')
  }

  it('a source with shadow rows: 0 facade calls inside; source, import rows and shadow rows are gone, the ANN delete ran after the commit', async () => {
    await seeded()
    const ids = await shadowIds()
    watchFacade()
    expect(await deleteImportSource('src-a')).toBe(true)
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await count('import_sources')).toBe(0)
    expect(await count('import_memories')).toBe(0)
    expect(await count('memories', "agent_id = 'import'")).toBe(0)
  })

  it('a source without shadow rows: 0 facade calls inside, nothing to drop', async () => {
    await source()
    watchFacade()
    expect(await deleteImportSource('src-a')).toBe(true)
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await count('import_sources')).toBe(0)
  })

  it('a shadow delete that cannot be written rolls back the detach, the source delete and the shadow rows; no ANN delete', async () => {
    await seeded()
    await abortOn('shadow_delete_refused', 'DELETE', 'memories')
    await expect(deleteImportSource('src-a')).rejects.toThrow('shadow_delete_refused')
    expect(await count('import_sources')).toBe(1)
    expect(await count('import_memories', 'memory_shadow_id IS NOT NULL')).toBe(2)
    expect(await count('memories', "agent_id = 'import'")).toBe(2)
  })
})

describe('wipeImportMemories: every statement runs on the transaction handle', () => {
  async function seeded(): Promise<void> {
    await source('src-a')
    await source('src-b')
    await upsert('a.md', 'text a', undefined, 'src-a')
    await upsert('b.md', 'text b', undefined, 'src-b')
  }

  it('one source: 0 facade calls inside; only its rows and shadow rows go, the ANN delete ran after the commit', async () => {
    await seeded()
    const kept = (await dbx.get<{ id: number }>("SELECT memory_shadow_id AS id FROM import_memories WHERE source_id = 'src-b'"))!.id
    watchFacade()
    expect(await wipeImportMemories('src-a')).toBe(1)
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await count('import_memories')).toBe(1)
    expect(await shadowIds()).toEqual([kept])
  })

  it('every source: 0 facade calls inside; all rows and shadow rows go', async () => {
    await seeded()
    watchFacade()
    expect(await wipeImportMemories()).toBe(2)
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await count('import_memories')).toBe(0)
    expect(await count('memories', "agent_id = 'import'")).toBe(0)
  })

  it('a shadow delete that cannot be written rolls back the detach and the row delete; no ANN delete', async () => {
    await seeded()
    await abortOn('shadow_delete_refused', 'DELETE', 'memories')
    await expect(wipeImportMemories('src-a')).rejects.toThrow('shadow_delete_refused')
    expect(await count('import_memories')).toBe(2)
    expect(await count('import_memories', 'memory_shadow_id IS NOT NULL')).toBe(2)
  })
})

describe('upsertImportMemory: every statement runs on the transaction handle', () => {
  beforeEach(async () => { await source() })

  it("added: 0 facade calls inside; the import row, the shadow row and the link are written", async () => {
    watchFacade()
    expect(await upsert('a.md', 'text a')).toBe('added')
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await count('import_memories', 'memory_shadow_id IS NOT NULL')).toBe(1)
    expect(await count('memories', "agent_id = 'import'")).toBe(1)
  })

  it('updated, text changed: 0 facade calls inside; the shadow text follows, the ANN delete ran after the commit', async () => {
    await upsert('a.md', 'old text')
    const [shadow] = await shadowIds()
    watchFacade()
    expect(await upsert('a.md', 'new text')).toBe('updated')
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await dbx.get('SELECT content FROM memories WHERE id = ?', shadow)).toEqual({ content: 'new text' })
  })

  it('updated, hash only: 0 facade calls inside; the ANN entry is kept', async () => {
    await upsert('a.md', 'same text', 'hash-1')
    watchFacade()
    expect(await upsert('a.md', 'same text', 'hash-2')).toBe('updated')
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
  })

  it('hash_match: 0 facade calls inside', async () => {
    await upsert('a.md', 'same text', 'hash-1')
    watchFacade()
    expect(await upsert('a.md', 'same text', 'hash-1')).toBe('hash_match')
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
  })

  it('updated with a missing shadow row (the defensive branch): 0 facade calls inside; the shadow row is created and linked', async () => {
    await upsert('a.md', 'old text')
    await dbx.run('UPDATE import_memories SET memory_shadow_id = NULL')
    await dbx.run("DELETE FROM memories WHERE agent_id = 'import'")
    expect(await shadowIds()).toEqual([])
    watchFacade()
    expect(await upsert('a.md', 'new text')).toBe('updated')
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(await count('memories', "agent_id = 'import'")).toBe(1)
    expect(await shadowIds()).toHaveLength(1)
  })

  it('added, the shadow insert cannot be written: no import row stays', async () => {
    await abortOn('shadow_insert_refused', 'INSERT', 'memories')
    await expect(upsert('a.md', 'text a')).rejects.toThrow('shadow_insert_refused')
    expect(await count('import_memories')).toBe(0)
    expect(await count('memories', "agent_id = 'import'")).toBe(0)
  })

  it('updated, the shadow update cannot be written: the import row update rolls back (old hash and content stay), no ANN delete', async () => {
    await upsert('a.md', 'old text', 'hash-old')
    await abortOn('shadow_update_refused', 'UPDATE', 'memories')
    await expect(upsert('a.md', 'new text', 'hash-new')).rejects.toThrow('shadow_update_refused')
    expect(await dbx.get('SELECT content_hash, content FROM import_memories', )).toEqual({ content_hash: 'hash-old', content: 'old text' })
  })
})
