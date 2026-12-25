// The vector and memory modules on the async db facade: the transaction bodies run on the transaction handle, a
// failed multi-statement write leaves nothing behind, the vec0 delete joins the transaction of its caller, the
// tenant is bound in the delete statement, and the boot import-shadow backfill stays synchronous.
// Real database (useTestDb), no mocks (the spies only count calls). Each test names the line it protects.
// PostgreSQL only (the file is in the PORTED list). The vector entry is the memory_embeddings row
// (syncVecMemoryEmbeddingUpdate writes it there). The SQLite-only cells (the raw-handle BEGIN spy, the synchronous boot
// backfill on the raw handle) are removed with the SQLite side; the import shadow rows are tested on the async import
// path (upsertImportMemory) below. One PostgreSQL behaviour that looks wrong is pinned as a FINDING, not as a fix.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { useTestDb, testDdl } from './helpers/with-test-db.js'
import type { Tx } from '../db/facade.js'
import {
  dbx, linkToNeighbors, upsertMemoryLink, syncVecMemoryDelete, insertImportSource, createTenant,
  deleteTenant as deleteTenantRaw,
  deleteMemoryRow, upsertImportMemory,
} from '../db.js'
import { deleteTenantMemory } from '../db/tenant-scoped.js'
import { syncVecMemoryEmbeddingUpdate } from '../db/vector.js'
import { runAs } from '../db/context.js'

// The delete runs the way the route runs it for a logged-in global admin: a tenant delete is refused outside a
// privileged database context (tenant-delete-token-context.pg.test.ts covers the refusal).
const deleteTenant = (id: string) => runAs.admin('tenant-delete-test', () => deleteTenantRaw(id))

// vault.json is file I/O and not what this suite is about.
vi.mock('../web/vault.js', () => ({ purgeSecretsForTenant: vi.fn().mockReturnValue(0) }))

useTestDb()
afterEach(() => { vi.restoreAllMocks() })

const DIM = 768
/** A unit-ish vector along the first axis with a small tilt: every pair of these is far above the link threshold. */
function vec(tilt: number): Buffer {
  const v = new Float32Array(DIM)
  v[0] = 1
  v[1] = tilt
  return Buffer.from(v.buffer)
}

async function addMemory(content: string, opts: { tilt?: number; tenant?: string; agent?: string } = {}): Promise<number> {
  const now = Math.floor(Date.now() / 1000)
  const row = (await dbx.get(`INSERT INTO memories (chat_id, content, sector, salience, category, agent_id, auto_generated, created_at, accessed_at, tenant_id)
     VALUES ('chat-1', ?, 'semantic', 1, 'warm', ?, 0, ?, ?, ?) RETURNING id`, content, opts.agent ?? 'agent-v', now, now, opts.tenant ?? 'default')) as { id: number }
  if (opts.tilt !== undefined) {
    const blob = vec(opts.tilt)
    await dbx.run('UPDATE memories SET embedding_blob = ? WHERE id = ?', blob, row.id)
    await syncVecMemoryEmbeddingUpdate(row.id, blob)
  }
  return row.id
}


const linkCount = async (src: number): Promise<number> =>
  ((await dbx.get('SELECT COUNT(*) AS n FROM memory_links WHERE src_id = ?', src)) as { n: number }).n
const memoryExists = async (id: number): Promise<boolean> => await dbx.get('SELECT 1 FROM memories WHERE id = ?', id) !== undefined
/** `on` is the handle to read through: inside a transaction body the transaction's own handle (PostgreSQL refuses the ambient one there). */
const vecExists = async (id: number, on: Pick<Tx, 'get'> = dbx): Promise<boolean> =>
  await on.get('SELECT 1 FROM memory_embeddings WHERE memory_id = ?', id) !== undefined

/**
 * Makes every write of one kind on one table fail with 'blocked' (optionally only for the rows `when` names). SQLite: a
 * a trigger function that raises an exception. The statement aborts, so the surrounding transaction rolls back.
 */
async function blockStatement(table: string, op: 'INSERT' | 'DELETE', name: string, when?: string): Promise<void> {
  await testDdl(dbx, `CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$`)
  await testDdl(dbx, `CREATE TRIGGER ${name} BEFORE ${op} ON ${table} FOR EACH ROW ${when ? `WHEN (${when})` : ''} EXECUTE FUNCTION ${name}_fn()`)
}

/** Counts the dbx calls made while a dbx.tx body is open (the body is the part between BEGIN and COMMIT). */
function spyDbxCallsInsideTxBodies(): { insideBody: () => number } {
  let inside = 0
  const realTx = dbx.tx.bind(dbx)
  vi.spyOn(dbx, 'tx').mockImplementation(((fn: Parameters<typeof dbx.tx>[0], opts?: Parameters<typeof dbx.tx>[1]) =>
    realTx(async (tx) => {
      const spies = (['get', 'run', 'all'] as const).map((m) => vi.spyOn(dbx, m))
      try {
        return await fn(tx)
      } finally {
        inside += spies.reduce((n, s) => n + s.mock.calls.length, 0)
        spies.forEach((s) => s.mockRestore())
      }
    }, opts)) as typeof dbx.tx)
  return { insideBody: () => inside }
}

describe('linkToNeighbors', () => {
  it('writes its links on the transaction handle: no dbx call while the body is open, and the links are there', async () => {
    const a = await addMemory('a', { tilt: 0 })
    const b = await addMemory('b', { tilt: 0.05 })
    const c = await addMemory('c', { tilt: 0.1 })
    const spy = spyDbxCallsInsideTxBodies()
    expect(await linkToNeighbors(a)).toBe(2)
    expect(spy.insideBody()).toBe(0)
    expect(await linkCount(a)).toBe(2)
    for (const id of [b, c]) expect(await dbx.get('SELECT 1 FROM memory_links WHERE src_id = ? AND dst_id = ?', a, id)).not.toBeUndefined()
  })

  it('a failing link write rolls back the links already written for the memory (all or none)', async () => {
    const a = await addMemory('a', { tilt: 0 })
    await addMemory('b', { tilt: 0.05 })
    const c = await addMemory('c', { tilt: 0.1 })
    await blockStatement('memory_links', 'INSERT', 'link_blocked', `NEW.dst_id = ${c}`)
    await expect(linkToNeighbors(a)).rejects.toThrow(/blocked/)
    expect(await linkCount(a)).toBe(0)
  })

  it('a memory without an embedding is no work and no transaction', async () => {
    const a = await addMemory('a')
    const tx = vi.spyOn(dbx, 'tx')
    expect(await linkToNeighbors(a)).toBe(0)
    expect(tx).not.toHaveBeenCalled()
  })
})

describe('upsertMemoryLink', () => {
  it('given a transaction handle it joins that transaction: a throw after the call leaves no link', async () => {
    const a = await addMemory('a')
    const b = await addMemory('b')
    await expect(dbx.tx(async (tx) => {
      await upsertMemoryLink(a, b, 'semantic', 0.5, tx)
      throw new Error('abort after the write')
    })).rejects.toThrow(/abort after the write/)
    expect(await linkCount(a)).toBe(0)
  })

  it('without a handle it writes through dbx and answers the row id, the same one on the update path', async () => {
    const a = await addMemory('a')
    const b = await addMemory('b')
    const first = await upsertMemoryLink(a, b, 'semantic', 0.4)
    expect(await upsertMemoryLink(a, b, 'semantic', 0.9)).toBe(first)
    expect(((await dbx.get('SELECT weight FROM memory_links WHERE id = ?', first)) as { weight: number }).weight).toBe(0.9)
  })
})

describe('deleteMemoryRow', () => {
  it('with a tenant the statement itself is bound to it: another tenant\'s row is not deleted', async () => {
    await createTenant('acme', 'Acme')
    const mine = await addMemory('mine', { tenant: 'acme' })
    const theirs = await addMemory('theirs', { tenant: 'default' })
    expect(await deleteMemoryRow(theirs, 'acme')).toBe(0)
    expect(await memoryExists(theirs)).toBe(true)
    expect(await deleteMemoryRow(mine, 'acme')).toBe(1)
    expect(await memoryExists(mine)).toBe(false)
  })

  it('without a tenant (the admin) it deletes by id', async () => {
    await createTenant('acme', 'Acme')
    const id = await addMemory('x', { tenant: 'acme' })
    expect(await deleteMemoryRow(id)).toBe(1)
  })
})

describe('deleteTenantMemory', () => {
  it('deletes the tenant\'s own row only, and says whether it did', async () => {
    await createTenant('acme', 'Acme')
    const mine = await addMemory('mine', { tenant: 'acme' })
    const theirs = await addMemory('theirs', { tenant: 'default' })
    expect(await deleteTenantMemory('acme', theirs)).toBe(false)
    expect(await memoryExists(theirs)).toBe(true)
    expect(await deleteTenantMemory('acme', mine)).toBe(true)
    expect(await memoryExists(mine)).toBe(false)
  })

  it('a failing row delete leaves the row and its vec entry (one transaction)', async () => {
    await createTenant('acme', 'Acme')
    const id = await addMemory('mine', { tenant: 'acme', tilt: 0.2 })
    await blockStatement('memories', 'DELETE', 'memory_delete_blocked')
    await expect(deleteTenantMemory('acme', id)).rejects.toThrow(/blocked/)
    expect(await memoryExists(id)).toBe(true)
    expect(await vecExists(id)).toBe(true)
  })

  it('the row delete and the vec delete run on the transaction (no dbx call while the body is open) and both are gone', async () => {
    await createTenant('acme', 'Acme')
    const id = await addMemory('mine', { tenant: 'acme', tilt: 0.2 })
    const spy = spyDbxCallsInsideTxBodies()
    expect(await deleteTenantMemory('acme', id)).toBe(true)
    expect(await memoryExists(id)).toBe(false)
    expect(await vecExists(id)).toBe(false)
    // syncVecMemoryDelete opens a nested transaction (a savepoint) in the open one and deletes on that handle: it
    // makes no get / run / all call on dbx itself
    expect(spy.insideBody()).toBe(0)
  })
})

describe('syncVecMemoryDelete', () => {
  // FINDING for a product decision (pinned as it is, not fixed here): syncVecMemoryDelete opens its own dbx.tx, which the
  // strict rule refuses inside an open transaction body. Its best-effort catch logs the refusal and returns, so on
  // PostgreSQL the delete does NOT join the caller's transaction: the embedding stays inside the body. (SQLite joined it.)
  // If the product makes the delete part of the caller's transaction, this cell flips and must be rewritten with it.
  it('FINDING: inside a dbx.tx body the embedding delete is refused and swallowed, so the embedding stays in the body', async () => {
    const id = await addMemory('m', { tilt: 0.2 })
    await expect(dbx.tx(async (tx) => {
      await syncVecMemoryDelete(id)
      expect(await vecExists(id, tx)).toBe(true)
      throw new Error('abort')
    })).rejects.toThrow(/abort/)
    expect(await vecExists(id)).toBe(true)
  })
})

describe('deleteTenant', () => {
  it('drops the memory rows and their vec entries together, in one transaction', async () => {
    await createTenant('gone', 'Gone')
    const id = await addMemory('m', { tenant: 'gone', tilt: 0.2 })
    const keep = await addMemory('k', { tenant: 'default', tilt: 0.3 })
    const result = await deleteTenant('gone')
    expect(result.memoriesDeleted).toBe(1)
    expect(await memoryExists(id)).toBe(false)
    expect(await vecExists(id)).toBe(false)
    expect(await memoryExists(keep)).toBe(true)
    expect(await vecExists(keep)).toBe(true)
  })

  it('a failure after the memories step rolls the memories and their vec entries back', async () => {
    await createTenant('gone', 'Gone')
    const id = await addMemory('m', { tenant: 'gone', tilt: 0.2 })
    await blockStatement('tenants', 'DELETE', 'tenant_delete_blocked')
    await expect(deleteTenant('gone')).rejects.toThrow(/blocked/)
    expect(await memoryExists(id)).toBe(true)
    expect(await vecExists(id)).toBe(true)
  })
})

// The import rows and their shadow `memories` rows on the async import path, the function the crawler calls. (The
// synchronous boot backfill of the same shadows is SQLite-only and goes with the SQLite side.)
describe('upsertImportMemory: the shadow row of an import row', () => {
  const ZWSP = String.fromCodePoint(0x200b)
  const addSource = async (): Promise<void> => {
    await insertImportSource({
      id: 's2', type: 'local', path: '/docs/s2', label: 's2', intervalHours: 4, enabled: true, now: 100,
      tenantId: 'default', vaultTokenRef: null, confluenceEmail: null, baseUrl: null,
    })
  }
  const countImportShadows = async (): Promise<number> => ((await dbx.get("SELECT COUNT(*) AS n FROM memories WHERE agent_id = 'import'")) as { n: number }).n

  it('creates the shadow row of an import row that has none on the next write, and links the two', async () => {
    await addSource()
    expect(await upsertImportMemory('s2', '/docs/i1.md', 'i1.md', 'h1', 'imported text', '', 10, 'default')).toBe('added')
    // the state the defensive branch exists for: an import row whose shadow is gone
    await dbx.run('UPDATE import_memories SET memory_shadow_id = NULL')
    await dbx.run("DELETE FROM memories WHERE agent_id = 'import'")
    expect(await upsertImportMemory('s2', '/docs/i1.md', 'i1.md', 'h2', 'imported text v2', '', 20, 'default')).toBe('updated')
    const row = (await dbx.get('SELECT memory_shadow_id AS id FROM import_memories WHERE file_path = ?', '/docs/i1.md')) as { id: number | null }
    expect(row.id).not.toBeNull()
    expect(await dbx.get('SELECT agent_id, content FROM memories WHERE id = ?', row.id)).toEqual({ agent_id: 'import', content: 'imported text v2' })
    expect(await countImportShadows()).toBe(1)
  })

  it('refuses a source with no visible text (skipped_blank): no import row, no shadow row, nothing thrown; the next real row still gets its shadow', async () => {
    await addSource()
    expect(await upsertImportMemory('s2', '/docs/blank.md', 'blank.md', 'h-blank', ZWSP, '', 10, 'default')).toBe('skipped_blank')
    expect(((await dbx.get('SELECT COUNT(*) AS n FROM import_memories')) as { n: number }).n).toBe(0)
    expect(await countImportShadows()).toBe(0)
    expect(await upsertImportMemory('s2', '/docs/real.md', 'real.md', 'h-real', 'a real text', '', 20, 'default')).toBe('added')
    expect(await countImportShadows()).toBe(1)
  })
})
