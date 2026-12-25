// The search boxes of the audit log, the token usage details, the token shadow counter and the kanban correlation
// ignore ASCII case. SQLite's LIKE did; PostgreSQL's does not, so each of them goes through likeNoCase. Upper and lower
// case on purpose, one row per searched column (so a column left on a plain LIKE turns red), and % / _ stay literal.
import { describe, it, expect } from 'vitest'
import { dbx, queryAuditLog, getTokenDetails, correlateWithKanban, queryTokenShadow, type AuditSource } from '../db.js'
import { bumpTokenShadow, totalsByTokenShadowCategory } from '../db/token-shadow.js'
import { useTestDb } from './helpers/with-test-db.js'

useTestDb()

type Row = Record<string, string | number>

async function insert(table: string, row: Row): Promise<number> {
  const cols = Object.keys(row)
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`
  return Number(((await dbx.get(sql, ...Object.values(row))) as { id: number }).id)
}

interface Searched {
  name: string
  source: AuditSource
  table: string
  /** Every NOT NULL column plus every searched one, with filler values that match none of the queries. */
  base: Row
  columns: string[]
  /** Writes the row a foreign key of this one points to. */
  parent?: (row: Row) => Promise<unknown>
}

const AUDIT: Searched[] = [
  { name: 'config changes', source: 'config', table: 'config_change_log', columns: ['key', 'old_value', 'new_value', 'actor'],
    base: { key: 'k', old_value: 'o', new_value: 'n', actor: 'a', created_at: 100 } },
  { name: 'idea status log', source: 'idea', table: 'idea_status_log', columns: ['idea_id', 'to_status', 'note', 'actor'],
    base: { idea_id: 'i', to_status: 's', note: 'n', actor: 'a', created_at: 100 },
    parent: (row) => dbx.run('INSERT INTO idea_box (id, title, created_at, updated_at) VALUES (?, ?, 100, 100) ON CONFLICT DO NOTHING', row.idea_id, 'idea') },
  { name: 'store file audit', source: 'store', table: 'store_file_audit', columns: ['rel_path', 'agent'],
    base: { rel_path: 'p', event_type: 'write', agent: 'a', created_at: 100 } },
  { name: 'diary: daily logs', source: 'diary', table: 'daily_logs', columns: ['content'],
    base: { agent_id: 'agent-a', date: '2026-01-01', content: 'c', created_at: 100 } },
  { name: 'diary: memories', source: 'diary', table: 'memories', columns: ['content', 'keywords'],
    base: { chat_id: 'chat-a', content: 'c', sector: 'semantic', agent_id: 'agent-a', category: 'warm', keywords: 'k', salience: 1, created_at: 100, accessed_at: 100 } },
  { name: 'agent audit log', source: 'agent', table: 'agent_audit_log', columns: ['agent_id', 'entity', 'action', 'detail'],
    base: { agent_id: 'a', entity: 'e', action: 'x', detail: 'd', created_at: 100 } },
  { name: 'hook audit log', source: 'hook', table: 'hook_audit_log', columns: ['agent_id', 'hook_type', 'verdict', 'tool_name', 'reason'],
    base: { agent_id: 'a', hook_type: 'h', verdict: 'v', tool_name: 't', reason: 'r', ts: 100 } },
]

describe.each(AUDIT)('queryAuditLog, $name', ({ source, table, base, columns, parent }) => {
  const add = async (row: Row): Promise<number> => {
    await parent?.(row)
    return insert(table, row)
  }
  const search = async (q: string): Promise<{ ids: number[]; total: number }> => {
    const res = await queryAuditLog({ sources: [source], q, limit: 50 })
    return { ids: res.entries.map((e) => Number(e.id)).sort((a, b) => a - b), total: res.total }
  }

  it('every searched column matches in a different case, both ways, and the total agrees', async () => {
    const ids = new Map<string, number>()
    for (const [i, col] of columns.entries()) ids.set(col, await add({ ...base, [col]: `Mixed Needle${i} Here` }))
    for (const [i, col] of columns.entries()) {
      for (const q of [`mixed needle${i}`, `MIXED NEEDLE${i} HERE`]) {
        expect(await search(q), `${col} / ${q}`).toEqual({ ids: [ids.get(col)], total: 1 })
      }
    }
  })

  it('a % or _ in the query is a literal', async () => {
    const col = columns[0]
    const percent = await add({ ...base, [col]: 'Rate 50% Off' })
    await add({ ...base, [col]: 'Rate 500 Off' })
    const underscore = await add({ ...base, [col]: 'Snake_Case' })
    await add({ ...base, [col]: 'SnakeXCase' })
    expect(await search('RATE 50%')).toEqual({ ids: [percent], total: 1 })
    expect(await search('%')).toEqual({ ids: [percent], total: 1 })
    expect(await search('snake_case')).toEqual({ ids: [underscore], total: 1 })
    expect(await search('_')).toEqual({ ids: [underscore], total: 1 })
  })
})

describe('queryAuditLog: the text match stays one condition next to the agent filter', () => {
  it('a keywords-only hit of another agent does not come back', async () => {
    const base: Row = { chat_id: 'chat-a', content: 'c', sector: 'semantic', category: 'warm', keywords: 'Zeta', salience: 1, created_at: 100, accessed_at: 100 }
    const own = await insert('memories', { ...base, agent_id: 'agent-a' })
    await insert('memories', { ...base, agent_id: 'agent-b' })
    const res = await queryAuditLog({ sources: ['diary'], q: 'ZETA', agent: 'agent-a', limit: 50 })
    expect(res.entries.map((e) => Number(e.id))).toEqual([own])
    expect(res.total).toBe(1)
  })
})

describe('getTokenDetails', () => {
  const COLUMNS = ['agent', 'tool_name', 'content_preview', 'task_title']
  // session_id is not searched: it names the row in the assertions.
  const usage = (session: string, over: Row = {}): Promise<number> =>
    insert('token_usage', { agent: 'a', session_id: session, timestamp: 100, tool_name: 't', content_preview: 'c', task_title: 'tt', ...over })
  // The rows are the table's own columns (SELECT *), so the key is session_id, whatever TokenDetail names it.
  const sessions = async (q: string, agent?: string): Promise<string[]> =>
    (await getTokenDetails({ q, agent })).map((r) => (r as unknown as { session_id: string }).session_id).sort()

  it('every searched column matches in a different case, both ways', async () => {
    for (const [i, col] of COLUMNS.entries()) await usage(col, { [col]: `Mixed Needle${i} Here` })
    for (const [i, col] of COLUMNS.entries()) {
      expect(await sessions(`mixed needle${i}`), col).toEqual([col])
      expect(await sessions(`MIXED NEEDLE${i} HERE`), col).toEqual([col])
    }
  })

  it('a % or _ in the query is a literal, and the agent filter still holds', async () => {
    await usage('percent', { content_preview: 'Rate 50% Off' })
    await usage('no-percent', { content_preview: 'Rate 500 Off' })
    await usage('underscore', { content_preview: 'Snake_Case' })
    await usage('no-underscore', { content_preview: 'SnakeXCase' })
    await usage('other-agent', { agent: 'b', task_title: 'Snake_Case' })
    expect(await sessions('rate 50%')).toEqual(['percent'])
    expect(await sessions('SNAKE_CASE')).toEqual(['other-agent', 'underscore'])
    expect(await sessions('SNAKE_CASE', 'a')).toEqual(['underscore'])
  })
})

describe('correlateWithKanban: the assignee matches ignoring ASCII case', () => {
  const usage = async (agent: string): Promise<void> => {
    for (const ts of [100, 300]) await insert('token_usage', { agent, session_id: agent, timestamp: ts })
  }
  const card = async (id: string, assignee: string): Promise<void> => {
    await dbx.run('INSERT INTO kanban_cards (id, title, assignee, created_at, updated_at) VALUES (?, ?, ?, 200, 200)', id, `card ${id}`, assignee)
  }
  const titles = async (agent: string): Promise<(string | null)[]> =>
    ((await dbx.all('SELECT task_title FROM token_usage WHERE agent = ? AND timestamp = 300', agent)) as { task_title: string | null }[]).map((r) => r.task_title)

  it('a display-name assignee is matched to the lower-case agent id, and the other way round', async () => {
    await usage('agent-a')
    await usage('Agent-B')
    await card('c-a', 'Agent-A')
    await card('c-b', 'agent-b')
    await correlateWithKanban()
    expect(await titles('agent-a')).toEqual(['card c-a'])
    expect(await titles('Agent-B')).toEqual(['card c-b'])
  })

  it('a % or _ in the agent id is a literal', async () => {
    await usage('a_b')
    await usage('c%d')
    await card('c-x', 'aXb')
    await card('c-y', 'cZZd')
    await correlateWithKanban()
    expect(await titles('a_b')).toEqual([null])
    expect(await titles('c%d')).toEqual([null])
  })
})

describe('the route filter of the token shadow counter', () => {
  const bump = (route: string): Promise<void> =>
    bumpTokenShadow({ day: '2026-11-10', category: 'cat-a', method: 'GET', route, caller: '', callerSource: 'none', client: 'none', target: '' }, 1)
  const routes = async (route: string): Promise<string[]> => (await queryTokenShadow({ fromDay: '2026-11-01', route, limit: 50 })).map((r) => r.route).sort()
  const total = async (route: string): Promise<number> =>
    (await totalsByTokenShadowCategory({ fromDay: '2026-11-01', route })).reduce((sum, t) => sum + Number(t.count), 0)

  it('matches in a different case, both ways, in the rows and in the totals', async () => {
    await bump('/api/Mixed-Route')
    await bump('/api/other')
    for (const q of ['mixed-route', 'MIXED-ROUTE']) {
      expect(await routes(q), q).toEqual(['/api/Mixed-Route'])
      expect(await total(q), q).toBe(1)
    }
    expect(await routes('API/OTHER')).toEqual(['/api/other'])
  })

  it('a % or _ in the filter is a literal', async () => {
    for (const route of ['/api/a_b', '/api/aXb', '/api/50%', '/api/500']) await bump(route)
    expect(await routes('A_B')).toEqual(['/api/a_b'])
    expect(await routes('50%')).toEqual(['/api/50%'])
    expect(await total('%')).toBe(1)
  })
})
