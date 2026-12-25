// W3-7b: the memory maintenance, read batch, span export mark and token usage calls of src/db/observability.ts
// on the async facade.
//  - every one of them is ONE dbx.tx and every statement of it runs on the tx handle (none through dbx itself),
//  - a failing statement rolls the whole unit back (a delete trigger / a raising trigger forces the failure),
//  - overlapped calls all land.
// Real database, one per test.
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  saveAgentMemory, runMemoryMaintenance, recordMemoryReadBatch, upsertOtelSpan, markOtelSpansExported, recordTokenUsageCalls, getTokenUsageCursor, logToolCall,
} from '../db.js'
import type { TokenUsageCall } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'
import { refuseWrite } from './helpers/refuse-write.js'
import { interleave } from './helpers/interleave.js'
import { parkFirstTxAt, untilSettledOrBlocked } from './helpers/tx-park.js'

// saveAgentMemory starts an embedding in the background: on a machine with an embedding server its late UPDATE lands in
// the middle of a test and shows up among the facade calls.
vi.mock('../db/vector.js', async (orig) => ({ ...(await orig<typeof import('../db/vector.js')>()), generateEmbedding: () => Promise.resolve(null) }))

const { dbx } = useTestDb()
afterEach(() => { vi.restoreAllMocks() })

const DAY = 86400
const nowS = () => Math.floor(Date.now() / 1000)

async function mem(content: string, category: string, agentId: string, ageDays = 0): Promise<number> {
  await saveAgentMemory(agentId, content, category, 'kw')
  const row = (await dbx.get('SELECT id FROM memories WHERE agent_id = ? ORDER BY id DESC LIMIT 1', agentId)) as { id: number }
  await dbx.run('UPDATE memories SET created_at = ? WHERE id = ?', nowS() - ageDays * DAY, row.id)
  return row.id
}

async function cat(id: number): Promise<string> {
  return ((await dbx.get('SELECT category FROM memories WHERE id = ?', id)) as { category: string }).category
}

/** Counts the facade entry points used OUTSIDE a transaction handle, and the transactions opened. */
function spyFacade(): { direct: string[]; txs: { n: number } } {
  const direct: string[] = []
  const txs = { n: 0 }
  for (const m of ['get', 'run', 'all', 'exec'] as const) {
    const real = dbx[m].bind(dbx) as (...a: unknown[]) => Promise<unknown>
    vi.spyOn(dbx, m).mockImplementation((async (sql: string, ...a: unknown[]) => {
      direct.push(sql.replace(/\s+/g, ' ').trim())
      return real(sql, ...a)
    }) as never)
  }
  const realTx = dbx.tx.bind(dbx)
  vi.spyOn(dbx, 'tx').mockImplementation(((fn: never, o: never) => { txs.n++; return realTx(fn, o) }) as never)
  return { direct, txs }
}

function call(over: Partial<TokenUsageCall>): TokenUsageCall {
  return {
    agent: 'a1', sessionId: 's1', timestamp: 1000, inputTokens: 10, outputTokens: 5,
    cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0, model: null, contentPreview: '', toolName: null,
    ...over,
  }
}

describe('recordMemoryReadBatch', () => {
  it('writes the whole batch in one transaction, every insert on the tx handle', async () => {
    const ids = [await mem('m1', 'warm', 'ag'), await mem('m2', 'warm', 'ag'), await mem('m3', 'warm', 'ag')]
    const spy = spyFacade()
    await recordMemoryReadBatch('ag', ids, 'search')
    expect(spy.txs.n).toBe(1)
    expect(spy.direct).toEqual([])
    expect(await dbx.get("SELECT COUNT(*) c FROM span_reads WHERE agent_id = 'ag' AND context = 'search'")).toEqual({ c: 3 })
  })

  it('an empty batch opens no transaction', async () => {
    const spy = spyFacade()
    await recordMemoryReadBatch('ag', [], 'search')
    expect(spy.txs.n).toBe(0)
    expect(spy.direct).toEqual([])
  })

  it('a failing insert in the middle rolls the whole batch back', async () => {
    const ids = [await mem('m1', 'warm', 'ag'), await mem('m2', 'warm', 'ag'), await mem('m3', 'warm', 'ag')]
    await refuseWrite(dbx, { name: 'fail_read', table: 'span_reads', message: 'forced', when: { column: 'memory_id', equals: String(ids[1]) } })
    await expect(recordMemoryReadBatch('ag', ids, 'direct')).rejects.toThrow('forced')
    expect(await dbx.get('SELECT COUNT(*) c FROM span_reads')).toEqual({ c: 0 })
  })

  it('overlapped batches all land', async () => {
    const a = await mem('m1', 'warm', 'ag')
    const b = await mem('m2', 'warm', 'ag')
    await Promise.all([
      recordMemoryReadBatch('ag', [a, b], 'search'),
      recordMemoryReadBatch('ag', [a, b], 'heartbeat'),
      recordMemoryReadBatch('ag2', [a], 'direct'),
    ])
    expect(await dbx.get('SELECT COUNT(*) c FROM span_reads')).toEqual({ c: 5 })
  })
})

describe('markOtelSpansExported', () => {
  async function spans(n: number): Promise<{ trace_id: string; span_id: string }[]> {
    const out: { trace_id: string; span_id: string }[] = []
    for (let i = 0; i < n; i++) {
      await upsertOtelSpan({ trace_id: 't1', span_id: `s${i}`, agent_id: 'ag', operation: 'op', start_ms: 1, end_ms: 2, status: 'ok', parent_span_id: null, attributes: null })
      out.push({ trace_id: 't1', span_id: `s${i}` })
    }
    return out
  }
  const exported = async () => ((await dbx.get('SELECT COUNT(*) c FROM otel_spans WHERE exported_at IS NOT NULL')) as { c: number }).c

  it('marks the batch in one transaction on the tx handle', async () => {
    const pairs = await spans(3)
    // same span id under another trace: not part of the batch
    await upsertOtelSpan({ trace_id: 't2', span_id: 's0', agent_id: 'ag', operation: 'op', start_ms: 1, end_ms: 2, status: 'ok', parent_span_id: null, attributes: null })
    const spy = spyFacade()
    await markOtelSpansExported(pairs, 777)
    expect(spy.txs.n).toBe(1)
    expect(spy.direct).toEqual([])
    expect(await exported()).toBe(3)
    expect(await dbx.all("SELECT DISTINCT exported_at e FROM otel_spans WHERE trace_id = 't1'")).toEqual([{ e: 777 }])
    expect(await dbx.all("SELECT exported_at e FROM otel_spans WHERE trace_id = 't2'")).toEqual([{ e: null }])
  })

  it('an empty batch is a no-op without a transaction', async () => {
    const spy = spyFacade()
    await markOtelSpansExported([], 1)
    expect(spy.txs.n).toBe(0)
  })

  it('a failing update rolls the marks already set back', async () => {
    const pairs = await spans(3)
    await refuseWrite(dbx, { name: 'fail_mark', table: 'otel_spans', event: 'UPDATE', message: 'forced', when: { column: 'span_id', equals: 's2' } })
    await expect(markOtelSpansExported(pairs, 5)).rejects.toThrow('forced')
    expect(await exported()).toBe(0)
  })
})

describe('recordTokenUsageCalls', () => {
  const rows = async () => ((await dbx.get('SELECT COUNT(*) c FROM token_usage')) as { c: number }).c

  it('upserts the calls and moves the cursor in one transaction on the tx handle', async () => {
    const spy = spyFacade()
    await recordTokenUsageCalls([call({ timestamp: 1 }), call({ timestamp: 2 })], 'tenant-x', '/f.jsonl', 7, 99)
    expect(spy.txs.n).toBe(1)
    expect(spy.direct).toEqual([])
    expect(await rows()).toBe(2)
    expect(await dbx.all('SELECT DISTINCT tenant_id t FROM token_usage')).toEqual([{ t: 'tenant-x' }])
    expect(await getTokenUsageCursor('/f.jsonl')).toEqual({ last_line: 7, last_size: 99 })
  })

  it('a cursor write that fails takes the inserted calls with it', async () => {
    await refuseWrite(dbx, { name: 'fail_cursor', table: 'token_usage_cursors', message: 'forced' })
    await expect(recordTokenUsageCalls([call({ timestamp: 1 })], 'default', '/f.jsonl', 1, 1)).rejects.toThrow('forced')
    expect(await rows()).toBe(0)
    expect(await getTokenUsageCursor('/f.jsonl')).toBeUndefined()
  })

  it('a failing call insert leaves the cursor where it was', async () => {
    await dbx.run('INSERT INTO token_usage_cursors (file_path, last_line, last_size) VALUES (?, ?, ?)', '/f.jsonl', 1, 1)
    await refuseWrite(dbx, { name: 'fail_call', table: 'token_usage', message: 'forced', when: { column: 'timestamp', equals: '2' } })
    await expect(recordTokenUsageCalls([call({ timestamp: 1 }), call({ timestamp: 2 })], 'default', '/f.jsonl', 9, 9)).rejects.toThrow('forced')
    expect(await rows()).toBe(0)
    expect(await getTokenUsageCursor('/f.jsonl')).toEqual({ last_line: 1, last_size: 1 })
  })

  it('a repeated call fills a missing model instead of duplicating the row', async () => {
    await recordTokenUsageCalls([call({ model: null })], 'default', '/f.jsonl', 1, 1)
    await recordTokenUsageCalls([call({ model: 'm-1' })], 'default', '/f.jsonl', 2, 2)
    expect(await rows()).toBe(1)
    expect(await dbx.get('SELECT model FROM token_usage')).toEqual({ model: 'm-1' })
  })
})

describe('runMemoryMaintenance', () => {
  async function seed(): Promise<{ warm: number; cold: number }> {
    const warm = await mem('old warm', 'warm', 'ag', 40)
    const cold = await mem('cold read by two', 'cold', 'ag', 40)
    const t = nowS() - DAY
    for (const agent of ['x', 'y']) {
      await dbx.run('INSERT INTO span_reads (agent_id, memory_id, read_at, context) VALUES (?, ?, ?, ?)', agent, cold, t, 'direct')
    }
    return { warm, cold }
  }
  const versions = async () => dbx.all("SELECT memory_id, category FROM memory_versions WHERE changed_by = 'system:maintenance' ORDER BY id")

  it('runs both tier moves, their version log and the prune as ONE transaction on the tx handle', async () => {
    const { warm, cold } = await seed()
    await dbx.run('INSERT INTO memory_versions(memory_id, content, category, keywords, changed_at, changed_by, change_type) VALUES (?,?,?,?,?,?,?)', warm, 'ancient', 'warm', null, 1, 'old', 'update')
    const spy = spyFacade()
    const res = await runMemoryMaintenance()
    expect(spy.txs.n).toBe(1)
    expect(spy.direct).toEqual([])
    expect(res).toEqual({ warmToCold: 1, coldToWarm: 1, prunedVersions: 1 })
    expect(await cat(warm)).toBe('cold')
    expect(await cat(cold)).toBe('warm')
    expect(await versions()).toEqual([{ memory_id: warm, category: 'cold' }, { memory_id: cold, category: 'warm' }])
  })

  it('a failure in the cold -> warm step rolls the warm -> cold move and its version rows back', async () => {
    const { warm, cold } = await seed()
    await refuseWrite(dbx, { name: 'fail_up', table: 'memories', event: 'UPDATE', message: 'forced', when: { column: 'category', equals: 'warm' } })
    await expect(runMemoryMaintenance()).rejects.toThrow('forced')
    expect(await cat(warm)).toBe('warm')
    expect(await cat(cold)).toBe('cold')
    expect(await versions()).toEqual([])
  })

  it('a failing version log insert leaves the category untouched', async () => {
    const { warm } = await seed()
    await refuseWrite(dbx, { name: 'fail_log', table: 'memory_versions', message: 'forced', when: { column: 'changed_by', equals: 'system:maintenance' } })
    await expect(runMemoryMaintenance()).rejects.toThrow('forced')
    expect(await cat(warm)).toBe('warm')
  })

  it('a log row is written for exactly the memories that move (the candidate list matches the update)', async () => {
    const { warm } = await seed()
    await mem('young warm', 'warm', 'ag', 1)
    await mem('hot stays', 'hot', 'ag', 400)
    await runMemoryMaintenance()
    expect((await versions() as { memory_id: number; category: string }[]).filter((v) => v.category === 'cold')).toEqual([{ memory_id: warm, category: 'cold' }])
  })

  it('overlapped runs do not double-move or double-log', async () => {
    const { warm, cold } = await seed()
    const [a, b] = await Promise.all([runMemoryMaintenance(), runMemoryMaintenance()])
    expect(a.warmToCold + b.warmToCold).toBe(1)
    expect(a.coldToWarm + b.coldToWarm).toBe(1)
    expect(await cat(warm)).toBe('cold')
    expect(await cat(cold)).toBe('warm')
    expect(await versions()).toHaveLength(2)
  })

  // The Promise.all cell above overlaps the two runs only by luck. Here the first run is parked after it read its
  // candidates and before it logs them, so the second one starts while those rows are still unmoved.
  async function parkedAtFirstLog<T>(other: () => Promise<T>): Promise<{ first: Awaited<ReturnType<typeof runMemoryMaintenance>>; other: T; state: string }> {
    const il = interleave()
    il.hold('first')
    const park = parkFirstTxAt(il, 'first', /^INSERT INTO memory_versions/)
    const first = runMemoryMaintenance()
    await il.reached('first')
    const second = other()
    const state = await untilSettledOrBlocked(second)
    il.open('first')
    const done = { first: await first, other: await second, state }
    park.mockRestore()
    return done
  }

  it('a second run waits for the warm candidates of an open one and logs nothing twice', async () => {
    const { warm, cold } = await seed()
    const r = await parkedAtFirstLog(() => runMemoryMaintenance())
    expect(r.state).toBe('blocked')
    expect(r.first.warmToCold + r.other.warmToCold).toBe(1)
    expect(r.first.coldToWarm + r.other.coldToWarm).toBe(1)
    expect(await versions()).toEqual([{ memory_id: warm, category: 'cold' }, { memory_id: cold, category: 'warm' }])
  })

  it('a second run waits for the cold candidates of an open one and logs nothing twice', async () => {
    const cold = await mem('cold read by two', 'cold', 'ag', 40)
    for (const agent of ['x', 'y']) {
      await dbx.run('INSERT INTO span_reads (agent_id, memory_id, read_at, context) VALUES (?, ?, ?, ?)', agent, cold, nowS() - DAY, 'direct')
    }
    const r = await parkedAtFirstLog(() => runMemoryMaintenance())
    expect(r.state).toBe('blocked')
    expect(r.first.coldToWarm + r.other.coldToWarm).toBe(1)
    expect(await versions()).toEqual([{ memory_id: cold, category: 'warm' }])
  })

  // span_reads has a foreign key to memories: the lock of the run must not be one that the key check waits for, or the
  // read log stalls behind maintenance (and a batch and a run can deadlock on two rows).
  it('an open run does not hold up the read log of its candidates', async () => {
    const { warm, cold } = await seed()
    const r = await parkedAtFirstLog(() => recordMemoryReadBatch('z', [warm, cold], 'search'))
    expect(r.state).toBe('settled')
    expect(await dbx.get("SELECT COUNT(*) c FROM span_reads WHERE agent_id = 'z'")).toEqual({ c: 2 })
  })
})

// logToolCall writes through upsertOtelSpan: with the module on dbx a driver-level test reaches it.
describe('logToolCall through the facade', () => {
  const spans = async () => ((await dbx.get('SELECT COUNT(*) c FROM otel_spans')) as { c: number }).c

  function slowOrFailingRun(mode: 'slow' | 'fail'): { release: () => void } {
    const real = dbx.run.bind(dbx)
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    vi.spyOn(dbx, 'run').mockImplementation((async (sql: string, ...a: unknown[]) => {
      if (!sql.includes('INTO otel_spans')) return real(sql, ...a)
      if (mode === 'fail') throw new Error('driver down')
      await gate
      return real(sql, ...a)
    }) as never)
    return { release }
  }

  it('resolves only after a slow driver wrote the span', async () => {
    const { release } = slowOrFailingRun('slow')
    let done = false
    const p = logToolCall('sess', 'Bash', 'ls', true, 'ag', 'toolu_1', 5).then(() => { done = true })
    await new Promise((r) => setTimeout(r, 20))
    expect(done).toBe(false)
    expect(await spans()).toBe(0)
    release()
    await p
    expect(await spans()).toBe(1)
  })

  it('a failing driver surfaces as a rejection, nothing is stored', async () => {
    slowOrFailingRun('fail')
    await expect(logToolCall('sess', 'Bash', 'ls', true, 'ag', 'toolu_2', 5)).rejects.toThrow('driver down')
    expect(await spans()).toBe(0)
  })
})
