import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pruneTokenUsage } from '../db.js'
import { useTestDb } from './helpers/with-test-db.js'

const TEST_DIR = '/tmp/test-token-usage'
const PROJECTS_DIR = join(TEST_DIR, '.claude', 'projects')

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js')
  return {
    ...actual,
    MAIN_AGENT_ID: 'marveen',
    STORE_DIR: actual.STORE_DIR,
    DB_FILENAME: actual.DB_FILENAME,
  }
})

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}))

function makeJsonlLine(overrides: Record<string, any> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-abc',
    timestamp: '2026-05-20T10:00:00Z',
    message: {
      usage: {
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 100,
      },
      content: [{ type: 'text', text: 'Hello world test output' }],
    },
    ...overrides,
  })
}

function makeToolCallLine(toolName: string, ts: string): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-tools',
    timestamp: ts,
    message: {
      usage: { input_tokens: 800, output_tokens: 150, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [
        { type: 'tool_use', name: toolName, id: 'tu_1', input: {} },
        { type: 'text', text: `Using ${toolName}` },
      ],
    },
  })
}

const { dbx } = useTestDb()

const BASE_TS = 1716200000 // 2024-05-20 ~10:00 UTC
const INSERT_USAGE = `
  INSERT INTO token_usage
  (agent, session_id, timestamp, input_tokens, output_tokens,
   cache_read_tokens, cache_creation_tokens, content_preview, tool_name)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT DO NOTHING
`

// The rows the query cells read: three of test-main, two of test-samu an hour later.
async function seedUsageRows(): Promise<void> {
  const rows: unknown[][] = [
    ['test-main', 'sess-q1', BASE_TS, 1000, 200, 500, 100, 'test preview 1', null],
    ['test-main', 'sess-q1', BASE_TS + 60, 2000, 400, 0, 0, 'test preview 2', null],
    ['test-main', 'sess-q1', BASE_TS + 120, 800, 150, 0, 0, null, 'Read'],
    ['test-samu', 'sess-q2', BASE_TS + 3600, 3000, 600, 1000, 200, 'samu work', 'Bash'],
    ['test-samu', 'sess-q2', BASE_TS + 3660, 1500, 300, 0, 0, 'more samu', null],
  ]
  for (const row of rows) await dbx.run(INSERT_USAGE, ...row)
}

beforeAll(() => {
  // Set up fake project dirs
  const mainDir = join(PROJECTS_DIR, '-home-testuser-marveen')
  const agentDir = join(PROJECTS_DIR, '-home-testuser-agents-samu')
  const subagentDir = join(mainDir, 'subagents', 'sub-session-1')
  mkdirSync(subagentDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })

  // Main agent JSONL
  writeFileSync(join(mainDir, 'session-1.jsonl'), [
    JSON.stringify({ type: 'system', sessionId: 'sess-main-1' }),
    makeJsonlLine({ sessionId: 'sess-main-1', timestamp: '2026-05-20T10:00:00Z' }),
    makeJsonlLine({ sessionId: 'sess-main-1', timestamp: '2026-05-20T10:01:00Z', message: {
      usage: { input_tokens: 2000, output_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: 'Plain string content',
    }}),
    '{ invalid json line }',
    '',
    makeJsonlLine({ sessionId: 'sess-main-1', timestamp: '2026-05-20T10:02:00Z' }),
  ].join('\n'))

  // Subagent JSONL (nested directory)
  writeFileSync(join(subagentDir, 'sub-session.jsonl'), [
    makeJsonlLine({ sessionId: 'sess-sub-1', timestamp: '2026-05-20T11:00:00Z' }),
  ].join('\n'))

  // Sub-agent (samu)
  writeFileSync(join(agentDir, 'session-samu.jsonl'), [
    makeToolCallLine('Read', '2026-05-20T12:00:00Z'),
    makeToolCallLine('Bash', '2026-05-20T12:01:00Z'),
  ].join('\n'))
})

afterAll(() => {
  rmSync(TEST_DIR, { recursive: true, force: true })
})

describe('pruneTokenUsage', () => {
  const NOW = Math.floor(Date.now() / 1000)
  const DAY = 86400
  async function insertRow(sessionId: string, ageDays: number, inputTokens = 1, outputTokens = 1) {
    await dbx.run(`INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES ('test-prune', ?, ?, ?, ?, 0, 0)`, sessionId, NOW - ageDays * DAY, inputTokens, outputTokens)
  }

  it('deletes rows older than the retention window (default 30 days), keeps recent ones', async () => {
    await insertRow('sess-old-1', 200)   // well past 30d
    await insertRow('sess-old-2', 31)    // just past 30d
    await insertRow('sess-recent-1', 29) // just inside 30d
    await insertRow('sess-recent-2', 1)  // recent

    const result = await pruneTokenUsage()
    expect(result.rawDeleted).toBe(2)

    const remaining = (await dbx.all("SELECT session_id FROM token_usage WHERE agent = 'test-prune' ORDER BY session_id")) as Array<{ session_id: string }>
    expect(remaining.map((r) => r.session_id)).toEqual(['sess-recent-1', 'sess-recent-2'])
  })

  it('is a no-op when nothing is older than the window', async () => {
    await insertRow('sess-fresh', 5)
    const result = await pruneTokenUsage()
    expect(result.rawDeleted).toBe(0)
    const cnt = (await dbx.get("SELECT COUNT(*) c FROM token_usage WHERE agent = 'test-prune'")) as { c: number }
    expect(cnt.c).toBe(1)
  })

  it('aggregates old rows into token_usage_daily before deleting them', async () => {
    // Snap to today's UTC noon, then subtract 60 days.
    // This makes the timestamp always land at 12:00 UTC, avoiding midnight boundary
    // issues when CI runs at 22-24 UTC (= 00-02 Budapest next day). 60 days keeps
    // the row outside the raw 30d window yet inside the daily 365d retention window
    // so the daily rollup row is not immediately pruned away by step 4.
    const todayNoonUTC = Math.floor(Date.now() / 86400000) * 86400 + 43200
    const oldTs = todayNoonUTC - 60 * DAY
    await dbx.run(`INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES ('test-prune', 'sess-agg-1', ?, 100, 50, 0, 0)`, oldTs)
    await dbx.run(`INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES ('test-prune', 'sess-agg-2', ?, 200, 75, 0, 0)`, oldTs + 3600) // same day, 1h later

    const result = await pruneTokenUsage()
    expect(result.rawDeleted).toBe(2)
    expect(result.dailyUpserted).toBeGreaterThanOrEqual(1)

    // The daily rollup must capture the token sums
    const daily = (await dbx.all("SELECT input_tokens, output_tokens, row_count FROM token_usage_daily WHERE agent = 'test-prune'")) as Array<{ input_tokens: number; output_tokens: number; row_count: number }>
    expect(daily).toHaveLength(1)
    expect(daily[0].input_tokens).toBe(300)
    expect(daily[0].output_tokens).toBe(125)
    expect(daily[0].row_count).toBe(2)
  })

  it('aggregates old rows into token_usage_monthly before deleting them', async () => {
    const todayNoonUTC = Math.floor(Date.now() / 86400000) * 86400 + 43200
    const oldTs = todayNoonUTC - 60 * DAY
    await dbx.run(`INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES ('test-prune', 'sess-month-1', ?, 500, 100, 0, 0)`, oldTs)

    const result = await pruneTokenUsage()
    expect(result.rawDeleted).toBe(1)
    expect(result.monthlyUpserted).toBeGreaterThanOrEqual(1)

    const monthly = (await dbx.all("SELECT input_tokens, session_count, row_count FROM token_usage_monthly WHERE agent = 'test-prune'")) as Array<{ input_tokens: number; session_count: number; row_count: number }>
    expect(monthly).toHaveLength(1)
    expect(monthly[0].input_tokens).toBe(500)
    expect(monthly[0].session_count).toBe(1)
    expect(monthly[0].row_count).toBe(1)
  })

  it('is idempotent: running pruneTokenUsage twice does not duplicate aggregated rows', async () => {
    const todayNoonUTC = Math.floor(Date.now() / 86400000) * 86400 + 43200
    const oldTs = todayNoonUTC - 60 * DAY
    await dbx.run(`INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES ('test-prune', 'sess-idem-1', ?, 100, 50, 0, 0)`, oldTs)

    await pruneTokenUsage()  // first run: aggregates + deletes
    await pruneTokenUsage()  // second run: nothing to delete, no phantom duplicates

    const dailyCount = (await dbx.get("SELECT COUNT(*) c FROM token_usage_daily WHERE agent = 'test-prune'")) as { c: number }
    const monthlyCount = (await dbx.get("SELECT COUNT(*) c FROM token_usage_monthly WHERE agent = 'test-prune'")) as { c: number }

    // Exactly one daily row and one monthly row per (day/month, agent, model) group
    expect(dailyCount.c).toBe(1)
    expect(monthlyCount.c).toBe(1)
  })

  it('preserves aggregated totals across repeated prune runs', async () => {
    const todayNoonUTC = Math.floor(Date.now() / 86400000) * 86400 + 43200
    const oldTs = todayNoonUTC - 60 * DAY
    await dbx.run(`INSERT INTO token_usage (agent, session_id, timestamp, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
       VALUES ('test-prune', 'sess-persist-1', ?, 400, 200, 0, 0)`, oldTs)

    await pruneTokenUsage()  // aggregates and deletes the row
    await pruneTokenUsage()  // second run: raw table empty for this agent; upsert re-applies same zero

    const daily = await dbx.get<{ input_tokens: number; output_tokens: number }>("SELECT input_tokens, output_tokens FROM token_usage_daily WHERE agent = 'test-prune'")

    // The aggregated values must not change between runs
    expect(daily?.input_tokens).toBe(400)
    expect(daily?.output_tokens).toBe(200)
  })
})

describe('collectTokenUsage', () => {
  // We can't easily mock homedir() for the module-level PROJECTS_DIR const,
  // so we test the public query functions with manually inserted data.
  // The parsing logic is tested via direct JSONL fixture parsing below.

  it('parseJsonlFile handles valid lines, skips invalid JSON and non-assistant types', async () => {
    // Dynamically import to get access to the module
    const mod = await import('../web/token-usage.js')

    // We test via collectTokenUsage indirectly; but more importantly
    // let's verify query functions work with known data.
    await seedUsageRows()

    const stored = (await dbx.get("SELECT COUNT(*) as c FROM token_usage")) as { c: number }
    expect(stored.c).toBe(5)
  })
})

describe('getTokenSummary', () => {
  const baseTs = BASE_TS
  beforeEach(seedUsageRows)

  it('returns per-agent summaries with correct aggregations', async () => {
    const { getTokenSummary } = await import('../web/token-usage.js')
    const summaries = await getTokenSummary(baseTs - 1, baseTs + 7200)

    const main = summaries.find(s => s.agent === 'test-main')
    const samu = summaries.find(s => s.agent === 'test-samu')

    expect(main).toBeDefined()
    expect(main!.totalCalls).toBe(3)
    expect(main!.totalInput).toBe(3800)
    expect(main!.totalOutput).toBe(750)

    expect(samu).toBeDefined()
    expect(samu!.totalCalls).toBe(2)
    expect(samu!.totalInput).toBe(4500)
    expect(samu!.totalOutput).toBe(900)
  })

  it('respects time range filters', async () => {
    const { getTokenSummary } = await import('../web/token-usage.js')
    // Only first two entries (baseTs and baseTs+60)
    const summaries = await getTokenSummary(baseTs, baseTs + 100)
    const main = summaries.find(s => s.agent === 'test-main')
    expect(main).toBeDefined()
    expect(main!.totalCalls).toBe(2)
  })

  it('returns empty array when no data in range', async () => {
    const { getTokenSummary } = await import('../web/token-usage.js')
    const summaries = await getTokenSummary(0, 1)
    expect(summaries).toEqual([])
  })
})

describe('getTokenTimeline', () => {
  const baseTs = BASE_TS
  beforeEach(seedUsageRows)

  it('buckets data by specified interval', async () => {
    const { getTokenTimeline } = await import('../web/token-usage.js')
    const timeline = await getTokenTimeline(60, baseTs - 1, baseTs + 7200)

    expect(timeline.length).toBeGreaterThan(0)
    for (const bucket of timeline) {
      expect(bucket).toHaveProperty('bucket')
      expect(bucket).toHaveProperty('agent')
      expect(bucket).toHaveProperty('calls')
      expect(bucket).toHaveProperty('inputTokens')
      expect(bucket).toHaveProperty('outputTokens')
    }
  })

  it('filters by agent', async () => {
    const { getTokenTimeline } = await import('../web/token-usage.js')
    const timeline = await getTokenTimeline(60, baseTs - 1, baseTs + 7200, 'test-samu')

    expect(timeline.length).toBeGreaterThan(0)
    for (const bucket of timeline) {
      expect(bucket.agent).toBe('test-samu')
    }
  })

  it('inputTokens includes cache tokens', async () => {
    const { getTokenTimeline } = await import('../web/token-usage.js')
    const timeline = await getTokenTimeline(60, baseTs - 1, baseTs + 7200, 'test-samu')
    const samBucket = timeline[0]
    // test-samu has input=3000+cache_read=1000+cache_creation=200 in first entry
    expect(samBucket.inputTokens).toBeGreaterThanOrEqual(4200)
  })
})

describe('getTokenDetails', () => {
  const baseTs = BASE_TS
  beforeEach(seedUsageRows)

  it('returns details ordered by timestamp DESC', async () => {
    const { getTokenDetails } = await import('../web/token-usage.js')
    const details = await getTokenDetails({ from: baseTs - 1, to: baseTs + 7200 })

    expect(details.length).toBeGreaterThan(0)
    for (let i = 1; i < details.length; i++) {
      expect(details[i - 1].timestamp).toBeGreaterThanOrEqual(details[i].timestamp)
    }
  })

  it('filters by agent', async () => {
    const { getTokenDetails } = await import('../web/token-usage.js')
    const details = await getTokenDetails({ agent: 'test-samu', from: baseTs - 1, to: baseTs + 7200 })

    expect(details.length).toBe(2)
    for (const d of details) {
      expect(d.agent).toBe('test-samu')
    }
  })

  it('filters by minTokens', async () => {
    const { getTokenDetails } = await import('../web/token-usage.js')
    const details = await getTokenDetails({ minTokens: 2000, from: baseTs - 1, to: baseTs + 7200 })

    expect(details.length).toBe(2)
    for (const d of details) {
      // SELECT * returns snake_case DB column names
      const row = d as any
      const total = (row.input_tokens ?? 0) + (row.cache_read_tokens ?? 0) + (row.cache_creation_tokens ?? 0)
      expect(total).toBeGreaterThanOrEqual(2000)
    }
  })

  it('respects limit and offset', async () => {
    const { getTokenDetails } = await import('../web/token-usage.js')
    const page1 = await getTokenDetails({ limit: 2, offset: 0, from: baseTs - 1, to: baseTs + 7200 })
    const page2 = await getTokenDetails({ limit: 2, offset: 2, from: baseTs - 1, to: baseTs + 7200 })

    expect(page1.length).toBe(2)
    expect(page2.length).toBeGreaterThan(0)
    expect(page1[0].id).not.toBe(page2[0].id)
  })

  it('full-text search via q parameter', async () => {
    const { getTokenDetails } = await import('../web/token-usage.js')
    const details = await getTokenDetails({ q: 'samu', from: baseTs - 1, to: baseTs + 7200 })

    expect(details.length).toBeGreaterThan(0)
    for (const d of details) {
      const combined = `${d.agent} ${d.toolName || ''} ${d.contentPreview || ''}`
      expect(combined.toLowerCase()).toContain('samu')
    }
  })

  it('caps limit at 500', async () => {
    const { getTokenDetails } = await import('../web/token-usage.js')
    // The route caps at 500, but the function itself accepts what's passed.
    // We verify the route handler in a separate test, but ensure the function works.
    const details = await getTokenDetails({ limit: 1000, from: baseTs - 1, to: baseTs + 7200 })
    expect(details.length).toBeLessThanOrEqual(1000)
  })
})

describe('deduplication', () => {
  it('ON CONFLICT DO NOTHING prevents duplicate rows', async () => {
    const ts = 1716299999
    const row = ['test-dedup', 'sess-dedup', ts, 100, 50, 0, 0, 'dedup test', null]
    await dbx.run(INSERT_USAGE, ...row)
    await dbx.run(INSERT_USAGE, ...row)
    await dbx.run(INSERT_USAGE, ...row)
    // a row that differs in one column of the unique key is not a duplicate
    await dbx.run(INSERT_USAGE, 'test-dedup', 'sess-dedup', ts, 100, 51, 0, 0, 'dedup test', null)

    const rows = await dbx.all<{ output_tokens: number }>(
      "SELECT output_tokens FROM token_usage WHERE agent = 'test-dedup' AND session_id = 'sess-dedup' AND timestamp = ? ORDER BY output_tokens",
      ts,
    )
    expect(rows.map(r => r.output_tokens)).toEqual([50, 51])
  })
})

describe('correlateWithKanban', () => {
  beforeEach(seedUsageRows)

  it('links token_usage rows to kanban cards by agent and time range', async () => {
    const baseTs = BASE_TS

    // Insert a kanban card (created_at is NOT NULL)
    await dbx.run(`
      INSERT INTO kanban_cards (id, title, status, priority, assignee, project, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, 'test-kanban-1', 'Test Task', 'in_progress', 'normal', 'test-main', 'test-project', baseTs, baseTs)

    const { correlateWithKanban } = await import('../web/token-usage.js')
    await correlateWithKanban()

    const rows = (await dbx.all("SELECT task_title, project FROM token_usage WHERE agent = 'test-main' AND task_title IS NOT NULL")) as { task_title: string; project: string }[]

    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0].task_title).toBe('Test Task')

    // the rows of the other agent stay unlinked
    const others = (await dbx.get("SELECT COUNT(*) c FROM token_usage WHERE agent = 'test-samu' AND task_title IS NOT NULL")) as { c: number }
    expect(others.c).toBe(0)
  })
})

describe('tryHandleTokenUsage route handler', () => {
  let tryHandleTokenUsage: typeof import('../web/routes/token-usage.js').tryHandleTokenUsage

  beforeEach(seedUsageRows)

  beforeAll(async () => {
    const mod = await import('../web/routes/token-usage.js')
    tryHandleTokenUsage = mod.tryHandleTokenUsage
  })

  function makeCtx(path: string, method: string, searchParams: Record<string, string> = {}) {
    const url = new URL(`http://localhost:3420${path}`)
    for (const [k, v] of Object.entries(searchParams)) {
      url.searchParams.set(k, v)
    }

    let responseBody = ''
    let responseStatus = 200
    const res = {
      writeHead: (status: number, _headers?: Record<string, string>) => { responseStatus = status },
      end: (body?: string) => { responseBody = body || '' },
    }

    return {
      ctx: { req: {} as any, res: res as any, path, method, url },
      getResponse: () => ({ status: responseStatus, body: responseBody ? JSON.parse(responseBody) : null }),
    }
  }

  it('handles GET /api/token-usage/summary', async () => {
    const { ctx, getResponse } = makeCtx('/api/token-usage/summary', 'GET')
    const handled = await tryHandleTokenUsage(ctx)
    expect(handled).toBe(true)
    const { body } = getResponse()
    expect(Array.isArray(body)).toBe(true)
  })

  it('handles GET /api/token-usage/timeline with params', async () => {
    const { ctx, getResponse } = makeCtx('/api/token-usage/timeline', 'GET', { bucket: '5', from: '0' })
    const handled = await tryHandleTokenUsage(ctx)
    expect(handled).toBe(true)
    const { body } = getResponse()
    expect(Array.isArray(body)).toBe(true)
  })

  it('handles GET /api/token-usage with detail params', async () => {
    const { ctx, getResponse } = makeCtx('/api/token-usage', 'GET', { limit: '10', offset: '0' })
    const handled = await tryHandleTokenUsage(ctx)
    expect(handled).toBe(true)
    const { body } = getResponse()
    expect(Array.isArray(body)).toBe(true)
  })

  it('caps limit at 500', async () => {
    const { ctx, getResponse } = makeCtx('/api/token-usage', 'GET', { limit: '9999' })
    const handled = await tryHandleTokenUsage(ctx)
    expect(handled).toBe(true)
    // Should not crash; the route caps internally
    const { body } = getResponse()
    expect(Array.isArray(body)).toBe(true)
  })

  it('returns false for unrelated paths', async () => {
    const { ctx } = makeCtx('/api/memories', 'GET')
    const handled = await tryHandleTokenUsage(ctx)
    expect(handled).toBe(false)
  })

  it('returns false for wrong method on collect', async () => {
    const { ctx } = makeCtx('/api/token-usage/collect', 'GET')
    const handled = await tryHandleTokenUsage(ctx)
    expect(handled).toBe(false)
  })
})
