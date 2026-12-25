import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import {
  logSkillUsage, getSkillUsageRows, getSkillUsageStats, getSkillUsageSummary,
} from '../db.js'
import { tryHandleSkillUsage } from '../web/routes/skill-usage.js'
import type { RouteContext } from '../web/routes/types.js'
import { useTestDb } from './helpers/with-test-db.js'

// Skill usage capture beyond the Skill tool: every row carries a `source` (migration 0070), the route
// validates it, and a repeat inside 60 s is one use. These run against the REAL db functions and the REAL
// route handler (the older skill-usage tests re-implement the SQL in a scratch database and so would
// stay green if the production statements broke).

function makeCtx(method: string, path: string, body?: object): { ctx: RouteContext; out: { status: number; body: any } } {
  const buf = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
  // a stream that holds the body until it is read: the route may ask the database before it reads it
  const req = Object.assign(Readable.from(buf.length ? [buf] : []), { method, headers: {} as Record<string, string> })
  const out = { status: 200, body: null as any }
  const res = {
    writeHead(s: number) { out.status = s },
    end(b?: string) { try { out.body = JSON.parse(b || '{}') } catch { out.body = b } },
  } as any
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url, role: 'admin', tenantId: null } as unknown as RouteContext, out }
}

async function post(body: object) {
  const { ctx, out } = makeCtx('POST', '/api/skill-usage', body)
  expect(await tryHandleSkillUsage(ctx)).toBe(true)
  return out
}

const { dbx } = useTestDb()

function rows(agent: string) {
  return dbx.all<any>('SELECT * FROM skill_usage WHERE agent_id = ? ORDER BY id', agent)
}

async function insertRaw(agent: string, skill: string, trigger: string, session: string | null, createdAt: number, source: string | null = null): Promise<void> {
  await dbx.run(
    'INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at, source) VALUES (?, ?, ?, ?, ?, ?)',
    agent, skill, trigger, session, createdAt, source,
  )
}

const now = () => Math.floor(Date.now() / 1000)

describe('POST /api/skill-usage with a source', () => {
  it('stores the source next to the trigger_type', async () => {
    const out = await post({ agent_id: 'src-a', skill_name: 'x', trigger_type: 'skill_read', session_id: 's1', source: 'bash_script' })
    expect(out.status).toBe(200)
    expect(out.body).toEqual({ ok: true })
    const [row] = await rows('src-a')
    expect(row.source).toBe('bash_script')
    expect(row.trigger_type).toBe('skill_read')
  })

  it.each([
    ['skill_tool', 'tool_call'],
    ['read_tool', 'skill_read'],
    ['bash_read', 'skill_read'],
    ['bash_script', 'skill_read'],
    ['api_read', 'skill_read'],
    ['slash', 'tool_call'],
  ])('accepts %s with trigger_type %s', async (source, trigger) => {
    const out = await post({ agent_id: 'src-a', skill_name: `s-${source}`, trigger_type: trigger, session_id: 's', source })
    expect(out.status).toBe(200)
    expect((await rows('src-a')).find((r) => r.skill_name === `s-${source}`)?.source).toBe(source)
  })

  it('a request without source stays valid (an old hook) and stores NULL', async () => {
    const out = await post({ agent_id: 'src-a', skill_name: 'x', trigger_type: 'tool_call', session_id: 's1' })
    expect(out.status).toBe(200)
    expect((await rows('src-a'))[0].source).toBeNull()
  })

  it('an explicit null source is accepted like a missing one', async () => {
    const out = await post({ agent_id: 'src-a', skill_name: 'x', trigger_type: 'skill_read', source: null })
    expect(out.status).toBe(200)
    expect((await rows('src-a'))[0].source).toBeNull()
  })

  // 'schedule' is a stored value, but only the schedule runner writes it: a client may not post it
  it.each(['nope', '', 'BASH_READ', 'toString', '__proto__', 'constructor', 'schedule'])('rejects the unknown source %j with 400 invalid_value on source', async (source) => {
    const out = await post({ agent_id: 'src-a', skill_name: 'x', trigger_type: 'skill_read', source })
    expect(out.status).toBe(400)
    expect(out.body.error).toBe('invalid_value')
    expect(out.body.field).toBe('source')
    // Reported as an unknown value, not as a trigger mismatch (an inherited key such as toString must not pass the lookup).
    expect(out.body.hint).toContain('must be one of')
    expect(await rows('src-a')).toHaveLength(0)
  })

  it.each([
    ['skill_tool', 'skill_read'],
    ['bash_read', 'tool_call'],
    ['api_read', 'tool_call'],
    ['slash', 'skill_read'],
  ])('rejects source %s paired with trigger_type %s', async (source, trigger) => {
    const out = await post({ agent_id: 'src-a', skill_name: 'x', trigger_type: trigger, source })
    expect(out.status).toBe(400)
    expect(out.body.field).toBe('source')
    expect(await rows('src-a')).toHaveLength(0)
  })

  it('a bad trigger_type is still reported on trigger_type', async () => {
    const out = await post({ agent_id: 'src-a', skill_name: 'x', trigger_type: 'weird', source: 'bash_read' })
    expect(out.status).toBe(400)
    expect(out.body.field).toBe('trigger_type')
  })

  it('missing required fields still 400', async () => {
    expect((await post({ agent_id: 'src-a', skill_name: 'x' })).status).toBe(400)
  })
})

describe('GET /api/skill-usage', () => {
  it('returns the source, and derives it for rows written before the column existed', async () => {
    const t = now()
    await insertRaw('src-g', 'old-tool', 'tool_call', null, t - 5, null)
    await insertRaw('src-g', 'old-read', 'skill_read', null, t - 4, null)
    await insertRaw('src-g', 'new-bash', 'skill_read', 's', t - 3, 'bash_script')
    const { ctx, out } = makeCtx('GET', '/api/skill-usage?agent_id=src-g')
    await tryHandleSkillUsage(ctx)
    const bySkill = Object.fromEntries((out.body as any[]).map((r) => [r.skill_name, r.source]))
    expect(bySkill).toEqual({ 'old-tool': 'skill_tool', 'old-read': 'read_tool', 'new-bash': 'bash_script' })
  })

  it('getSkillUsageRows reports the derived legacy value too', async () => {
    await insertRaw('src-g', 'legacy', 'tool_call', null, now(), null)
    expect((await getSkillUsageRows({ agentId: 'src-g' }))[0].source).toBe('skill_tool')
  })
})

describe('60 second dedup', () => {
  it('the same agent, skill, session and source inside the window is one row', async () => {
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_script')).toBe(true)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_script')).toBe(false)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_script')).toBe(false)
    expect(await rows('src-d')).toHaveLength(1)
  })

  it('through the route too', async () => {
    const body = { agent_id: 'src-d', skill_name: 'x', trigger_type: 'skill_read', session_id: 's1', source: 'bash_read' }
    expect((await post(body)).status).toBe(200)
    expect((await post(body)).status).toBe(200)
    expect(await rows('src-d')).toHaveLength(1)
  })

  it('a different session, source, skill or agent is a new row', async () => {
    await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_script')
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's2', 'bash_script')).toBe(true)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_read')).toBe(true)
    expect(await logSkillUsage('src-d', 'y', 'skill_read', 's1', 'bash_script')).toBe(true)
    expect(await logSkillUsage('src-d2', 'x', 'skill_read', 's1', 'bash_script')).toBe(true)
    await dbx.run("DELETE FROM skill_usage WHERE agent_id = 'src-d2'")
    expect(await rows('src-d')).toHaveLength(4)
  })

  it('writes again once the window has passed', async () => {
    await insertRaw('src-d', 'x', 'skill_read', 's1', now() - 61, 'bash_script')
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_script')).toBe(true)
    expect(await rows('src-d')).toHaveLength(2)
  })

  it('still dedups right at the edge of the window', async () => {
    await insertRaw('src-d', 'x', 'skill_read', 's1', now() - 59, 'bash_script')
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_script')).toBe(false)
  })

  it('a missing session_id dedups against a missing session_id', async () => {
    expect(await logSkillUsage('src-d', 'x', 'skill_read', null, 'bash_read')).toBe(true)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', undefined, 'bash_read')).toBe(false)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_read')).toBe(true)
  })

  it('the Skill-tool row and the SKILL.md read of one invocation both persist', async () => {
    expect(await logSkillUsage('src-d', 'x', 'tool_call', 's1', 'skill_tool')).toBe(true)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'read_tool')).toBe(true)
    expect(await rows('src-d')).toHaveLength(2)
  })

  it('an old hook (no source) keeps that pair apart: dedup keys on the derived source, not on NULL', async () => {
    expect(await logSkillUsage('src-d', 'x', 'tool_call', 's1')).toBe(true)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1')).toBe(true)
    expect(await logSkillUsage('src-d', 'x', 'tool_call', 's1')).toBe(false)
    expect(await rows('src-d')).toHaveLength(2)
  })

  it('an old-hook row and a new-hook row of the same path dedup each other', async () => {
    await insertRaw('src-d', 'x', 'skill_read', 's1', now(), null)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'read_tool')).toBe(false)
    expect(await logSkillUsage('src-d', 'x', 'skill_read', 's1', 'bash_read')).toBe(true)
  })
})

describe('counters are untouched for existing rows', () => {
  it('summary and stats count NULL-source rows exactly as before', async () => {
    const t = now()
    await insertRaw('src-s', 'counted', 'tool_call', null, t - 100, null)
    await insertRaw('src-s', 'counted', 'skill_read', null, t - 50, null)
    await insertRaw('src-s', 'counted', 'skill_read', 's', t - 10, 'bash_script')
    const summary = (await getSkillUsageSummary()).find((r) => r.skill_name === 'counted')!
    expect(summary.total_count).toBe(3)
    expect(summary.count_30d).toBe(3)
    expect(summary.last_used_at).toBe(t - 10)
    const stat = (await getSkillUsageStats()).find((r) => r.skill_name === 'counted')!
    expect(stat.call_count).toBe(1)
    expect(stat.read_count).toBe(2)
    expect(stat.total_count).toBe(3)
  })

  it('the dream-engine bucket query shape (skill_name only) sees every source alike', async () => {
    const t = now()
    await insertRaw('src-s', 'dream-skill', 'skill_read', 's', t - 10, 'api_read')
    await insertRaw('src-s', 'dream-skill', 'tool_call', 's', t - 20, null)
    const r = await dbx.get<any>(
      'SELECT skill_name, COUNT(*) AS n, MAX(created_at) AS last FROM skill_usage WHERE created_at > ? AND skill_name = ? GROUP BY skill_name',
      t - 86400, 'dream-skill',
    )
    expect(r.n).toBe(2)
    expect(r.last).toBe(t - 10)
  })
})

describe('the table constraint', () => {
  it('keeps the trigger_type CHECK: the new value set never needed a table rebuild', async () => {
    const insert = (trigger: string) => dbx.run('INSERT INTO skill_usage (agent_id, skill_name, trigger_type, created_at) VALUES (?, ?, ?, 1)', 'a', 'b', trigger)
    await expect(insert('bash_read')).rejects.toThrow(/check constraint/)
    // the same statement with an allowed value goes in: it is the value that was refused
    await expect(insert('skill_read')).resolves.toMatchObject({ changes: 1 })
  })
})
