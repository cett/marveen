// The audit / telemetry writers on the async facade (1017 W3-5). The sync driver finished every statement
// before the next line ran, so a dropped `await` could not show in a test that read the row back at once.
// These tests slow the driver down (the row exists only after the write has really been awaited) or make it
// fail (the failure must reach the caller, an audit row must not vanish silently), and they pin the two
// behaviour changes of the conversion: the skill-usage dedup is one statement, and the RBAC decision row is
// written before a refusal goes out.
// The injection points are the facade (dbx.run, dbx.tx and the statements of a transaction handle), so the same
// injection reaches the PostgreSQL path as well as the SQLite one.
//
// Privacy: neutral fixtures only (agent-a, user-a, tenant-a).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type http from 'node:http'
import { dbx } from '../db.js'
import {
  deleteRbacShadowRowsBefore, insertHookAuditLog, insertRbacShadowRow, logConfigChange, logSkillUsage,
  logStoreFileEvent, pruneAuditLogs, pruneHookAuditLog, pruneOtelSpans, pruneTokenUsage,
  queryAuditLog, writeAdminAuditLog, writeAgentAuditLog,
} from '../db/audit.js'
import { logger } from '../logger.js'
import { recordRbacDecision, resetPruneThrottleForTests, runRbacGate } from '../web/rbac-shadow-log.js'
import type { AuthResult } from '../web/auth-gate.js'
import { seedDbx, useTestDb } from './helpers/with-test-db.js'

useTestDb()

afterEach(() => {
  vi.restoreAllMocks()
  resetPruneThrottleForTests()
})

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const count = async (sql: string): Promise<number> => Number((await dbx.get<{ n: number | string }>(sql))?.n)

/** The driver answers late: a row is there only when the caller really awaited the statement. */
function slowDriver() {
  const real = dbx.run.bind(dbx)
  return vi.spyOn(dbx, 'run').mockImplementation(async (sql: string, ...params: unknown[]) => {
    await sleep(15)
    return real(sql, ...params)
  })
}

function failingDriver() {
  // A writer that runs in a transaction (logSkillUsage takes its key lock there) fails at the transaction entry, the others
  // at the statement: both are the same driver down, and both must reach the caller.
  vi.spyOn(dbx, 'tx').mockRejectedValue(new Error('driver down'))
  return vi.spyOn(dbx, 'run').mockRejectedValue(new Error('driver down'))
}

/** Every statement of a transaction body goes through `onStatement` first (it may wait, or throw). */
function interceptTxStatements(onStatement: (sql: string) => Promise<void>) {
  const real = dbx.tx.bind(dbx) as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => Promise<unknown>
  return vi.spyOn(dbx, 'tx').mockImplementation(((fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
    real((tx) => {
      const target = tx as Record<string, (...a: unknown[]) => unknown>
      const wrapped = new Proxy(target, {
        get(obj, key) {
          if (key === 'run') {
            return async (sql: string, ...params: unknown[]) => {
              await onStatement(sql)
              return obj.run(sql, ...params)
            }
          }
          const value = Reflect.get(obj, key, obj)
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(obj) : value
        },
      })
      return fn(wrapped)
    }, opts)) as never)
}

/** The same late answer one level down: a statement of a transaction (the sweep) and a statement of the facade. */
function slowDriverBelowFacade() {
  const wait = async () => { await sleep(15) }
  interceptTxStatements(wait)
  return slowDriver()
}

const NOW = Math.floor(Date.now() / 1000)
const OLD = NOW - 400 * 86400

const WRITERS: Array<{ name: string; call: () => Promise<unknown>; countSql: string }> = [
  {
    name: 'writeAgentAuditLog',
    call: () => writeAgentAuditLog({ agent_id: 'agent-a', entity: 'agent', action: 'create', entity_id: 'x' }),
    countSql: "SELECT COUNT(*) AS n FROM agent_audit_log WHERE action = 'create' AND entity = 'agent'",
  },
  {
    name: 'writeAdminAuditLog',
    call: () => writeAdminAuditLog('user-a', 'security.test', 'target-a', { k: 1 }),
    countSql: "SELECT COUNT(*) AS n FROM agent_audit_log WHERE entity = 'admin' AND action = 'security.test'",
  },
  {
    name: 'logConfigChange',
    call: () => logConfigChange('some.key', 'old', 'new', 'actor-a'),
    countSql: "SELECT COUNT(*) AS n FROM config_change_log WHERE key = 'some.key'",
  },
  {
    name: 'logStoreFileEvent',
    call: () => logStoreFileEvent('dir/file.md', 'create', 0, 12, 'agent-a', 'tenant-a'),
    countSql: "SELECT COUNT(*) AS n FROM store_file_audit WHERE rel_path = 'dir/file.md'",
  },
  {
    name: 'insertHookAuditLog',
    call: () => insertHookAuditLog({ agent_id: 'agent-a', hook_type: 'PreToolUse', verdict: 'allow', tool_name: 'Bash' }),
    countSql: "SELECT COUNT(*) AS n FROM hook_audit_log WHERE tool_name = 'Bash'",
  },
  {
    name: 'logSkillUsage',
    call: () => logSkillUsage('agent-a', 'skill-a', 'tool_call', 'session-a'),
    countSql: "SELECT COUNT(*) AS n FROM skill_usage WHERE skill_name = 'skill-a'",
  },
  {
    name: 'insertRbacShadowRow',
    call: () => insertRbacShadowRow({
      ts: NOW, tenantId: 'tenant-a', principalKind: 'session', principal: 'user-a', role: 'viewer', method: 'POST',
      route: '/api/x', permission: 'kanban:write', decision: 'would-deny', reason: 'r',
    }),
    countSql: "SELECT COUNT(*) AS n FROM rbac_shadow_log WHERE route = '/api/x'",
  },
]

describe('audit writers: the row exists once the call resolved (slow driver)', () => {
  it.each(WRITERS)('$name', async ({ call, countSql }) => {
    const before = await count(countSql)
    slowDriver()
    await call()
    expect((await count(countSql)) - before).toBe(1)
  })
})

describe('audit writers: a driver failure reaches the caller (an audit row must not vanish silently)', () => {
  it.each(WRITERS)('$name', async ({ call, countSql }) => {
    const before = await count(countSql)
    failingDriver()
    await expect(call()).rejects.toThrow('driver down')
    expect(await count(countSql)).toBe(before)
  })
})

describe('audit prunes: every statement is awaited (slow driver)', () => {
  it('pruneAuditLogs clears the four audit tables, the hook table and the spans', async () => {
    await dbx.run("INSERT INTO config_change_log (key, old_value, new_value, actor, created_at) VALUES ('k', 'a', 'b', 'u', ?)", OLD)
    await seedDbx(dbx).run("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('i', 'i', 'test', ?, ?, 'default') ON CONFLICT DO NOTHING", OLD, OLD) // the parent: idea_status_log has a foreign key
    await seedDbx(dbx).run("INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, created_at) VALUES ('i', NULL, 'new', 'u', ?)", OLD)
    await dbx.run("INSERT INTO store_file_audit (rel_path, event_type, is_sensitive, created_at) VALUES ('p', 'create', 0, ?)", OLD)
    await dbx.run("INSERT INTO agent_audit_log (agent_id, entity, action, created_at) VALUES ('a', 'agent', 'create', ?)", OLD)
    await dbx.run("INSERT INTO hook_audit_log (ts, hook_type, verdict) VALUES (?, 'Stop', 'allow')", OLD)
    await dbx.run("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, end_ms, status) VALUES ('t', 's', 'a', 'tool.x', ?, ?, 'ok')", OLD * 1000, OLD * 1000 + 5)
    slowDriverBelowFacade()
    await pruneAuditLogs()
    for (const table of ['config_change_log', 'idea_status_log', 'store_file_audit', 'hook_audit_log', 'otel_spans']) {
      expect(await count(`SELECT COUNT(*) AS n FROM ${table}`), table).toBe(0)
    }
    // The old agent_audit_log row is gone; what is left is the sweep's own journal row, written after the deletes.
    expect(await count('SELECT COUNT(*) AS n FROM agent_audit_log WHERE action = \'create\''), 'old row').toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM agent_audit_log WHERE action = \'retention_prune\''), 'journal row').toBe(1)
  })

  it('pruneHookAuditLog and pruneOtelSpans', async () => {
    await dbx.run("INSERT INTO hook_audit_log (ts, hook_type, verdict) VALUES (?, 'Stop', 'allow')", OLD)
    await dbx.run("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, end_ms, status) VALUES ('t', 's', 'a', 'tool.x', ?, ?, 'ok')", OLD * 1000, OLD * 1000 + 5)
    slowDriver()
    await pruneHookAuditLog()
    await pruneOtelSpans()
    expect(await count('SELECT COUNT(*) AS n FROM hook_audit_log')).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM otel_spans')).toBe(0)
  })

  // The timestamp column is the precondition: the insert below names it, so a missing column fails the cell.
  it('pruneTokenUsage aggregates before it deletes, and every step is awaited', async () => {
    await dbx.run(
      "INSERT INTO token_usage (agent, session_id, model, input_tokens, output_tokens, timestamp) VALUES ('agent-a', 'session-a', 'm', 10, 5, ?)",
      NOW - 200 * 86400,
    )
    slowDriver()
    const res = await pruneTokenUsage()
    expect(res.rawDeleted).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM token_usage')).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM token_usage_daily')).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM token_usage_monthly')).toBe(1)
  })

  it('deleteRbacShadowRowsBefore returns the number of removed rows', async () => {
    for (const ts of [OLD, OLD, NOW]) {
      await dbx.run(
        "INSERT INTO rbac_shadow_log (ts, tenant_id, principal_kind, principal, role, method, route, permission, decision, reason) VALUES (?, 'tenant-a', 'session', 'user-a', 'viewer', 'GET', '/r', 'p', 'permitted', '')",
        ts,
      )
    }
    slowDriver()
    expect(await deleteRbacShadowRowsBefore(NOW - 86400)).toBe(2)
    expect(await count('SELECT COUNT(*) AS n FROM rbac_shadow_log')).toBe(1)
  })
})

describe('logSkillUsage: the dedup and the insert are one statement', () => {
  it('five concurrent calls for one invocation write one row and exactly one answers true', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => logSkillUsage('agent-a', 'skill-a', 'tool_call', 'session-a')))
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await count("SELECT COUNT(*) AS n FROM skill_usage WHERE skill_name = 'skill-a'")).toBe(1)
  })

  it('the same holds with a slow driver, and with no session (session_id IS NULL matches NULL)', async () => {
    slowDriver()
    const results = await Promise.all([
      logSkillUsage('agent-a', 'skill-b', 'skill_read', null),
      logSkillUsage('agent-a', 'skill-b', 'skill_read', null),
      logSkillUsage('agent-a', 'skill-b', 'skill_read', null),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await count("SELECT COUNT(*) AS n FROM skill_usage WHERE skill_name = 'skill-b'")).toBe(1)
  })

  it('a different session, source or skill is a different use', async () => {
    const results = await Promise.all([
      logSkillUsage('agent-a', 'skill-c', 'tool_call', 'session-a'),
      logSkillUsage('agent-a', 'skill-c', 'tool_call', 'session-b'),
      logSkillUsage('agent-a', 'skill-c', 'tool_call', 'session-a', 'read_tool'),
      logSkillUsage('agent-a', 'skill-d', 'tool_call', 'session-a'),
      logSkillUsage('agent-b', 'skill-c', 'tool_call', 'session-a'),
    ])
    expect(results).toEqual([true, true, true, true, true])
  })

  it('a row older than the window does not swallow a new one; a source-less old row dedups under its derived source', async () => {
    await dbx.run("INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at) VALUES ('agent-a', 'skill-e', 'tool_call', 'session-a', ?)", NOW - 3600)
    expect(await logSkillUsage('agent-a', 'skill-e', 'tool_call', 'session-a')).toBe(true)
    await dbx.run("INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at) VALUES ('agent-a', 'skill-f', 'tool_call', 'session-a', ?)", NOW)
    expect(await logSkillUsage('agent-a', 'skill-f', 'tool_call', 'session-a', 'skill_tool')).toBe(false)
    expect(await logSkillUsage('agent-a', 'skill-f', 'tool_call', 'session-a', 'read_tool')).toBe(true)
  })

  it('stamps the resolved tenant on the row', async () => {
    await logSkillUsage('agent-a', 'skill-g', 'tool_call', 'session-a')
    const row = await dbx.get<{ tenant_id: string | null }>("SELECT tenant_id FROM skill_usage WHERE skill_name = 'skill-g'")
    expect(row?.tenant_id).toBe('default')
  })
})

describe('runRbacGate: the decision row is written before a refusal goes out, and a write fault changes nothing', () => {
  const viewer: AuthResult = { kind: 'session', user: 'user-a', role: 'viewer', tenantId: 'tenant-a' }

  function fakeRes(events: string[]) {
    return {
      writeHead: vi.fn(() => { events.push('response') }),
      setHeader: vi.fn(),
      end: vi.fn(),
    } as unknown as http.ServerResponse
  }

  it('enforce: the denied row is committed before the 403 is written', async () => {
    const events: string[] = []
    const real = dbx.run.bind(dbx)
    vi.spyOn(dbx, 'run').mockImplementation(async (sql: string, ...params: unknown[]) => {
      await sleep(15)
      const out = await real(sql, ...params)
      if (sql.startsWith('INSERT INTO rbac_shadow_log')) events.push('row')
      return out
    })
    expect(await runRbacGate(viewer, 'POST', '/api/kanban/cards', fakeRes(events), 'enforce')).toBe(false)
    expect(events).toEqual(['row', 'response'])
  })

  it('shadow: the would-deny row exists when the gate resolves, and the request proceeds', async () => {
    slowDriver()
    expect(await runRbacGate(viewer, 'POST', '/api/kanban/cards', fakeRes([]), 'shadow')).toBe(true)
    expect(await count("SELECT COUNT(*) AS n FROM rbac_shadow_log WHERE decision = 'would-deny'")).toBe(1)
  })

  it('a permitted non-admin request: the row exists when the gate resolves', async () => {
    slowDriver()
    expect(await runRbacGate(viewer, 'GET', '/api/memories', fakeRes([]), 'enforce')).toBe(true)
    expect(await count("SELECT COUNT(*) AS n FROM rbac_shadow_log WHERE decision = 'permitted'")).toBe(1)
  })

  it.each(['enforce', 'shadow'] as const)('%s: an ASYNC write failure keeps the decision and raises no unhandled rejection', async (mode) => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      failingDriver()
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
      const events: string[] = []
      const passed = await runRbacGate(viewer, 'POST', '/api/kanban/cards', fakeRes(events), mode)
      expect(passed).toBe(mode === 'shadow')
      expect(events).toEqual(mode === 'enforce' ? ['response'] : [])
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ decision: mode === 'enforce' ? 'denied' : 'would-deny' }), expect.stringContaining('insert failed'))
      expect(await runRbacGate(viewer, 'GET', '/api/memories', fakeRes([]), mode)).toBe(true)
      await sleep(30)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('the opportunistic prune is awaited: the old row is gone when the record resolves (slow driver)', async () => {
    await dbx.run(
      "INSERT INTO rbac_shadow_log (ts, tenant_id, principal_kind, principal, role, method, route, permission, decision, reason) VALUES (?, 'tenant-a', 'session', 'user-a', 'viewer', 'GET', '/old', 'p', 'permitted', '')",
      OLD,
    )
    slowDriver()
    expect(await recordRbacDecision(viewer, 'GET', '/api/memories', 'permitted')).toBe(true)
    expect(await count("SELECT COUNT(*) AS n FROM rbac_shadow_log WHERE route = '/old'")).toBe(0)
    expect(await count("SELECT COUNT(*) AS n FROM rbac_shadow_log WHERE route = '/api/memories'")).toBe(1)
  })

  it('a failing prune does not fail the record and raises no unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const real = dbx.run.bind(dbx)
      vi.spyOn(dbx, 'run').mockImplementation(async (sql: string, ...params: unknown[]) => {
        if (sql.startsWith('DELETE FROM rbac_shadow_log')) throw new Error('prune down')
        return real(sql, ...params)
      })
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
      expect(await recordRbacDecision(viewer, 'GET', '/api/memories', 'permitted')).toBe(true)
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.any(Error) }), expect.stringContaining('prune failed'))
      await sleep(30)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('recordRbacDecision answers false (never rejects) when the insert fails, true when the row is written', async () => {
    failingDriver()
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined)
    expect(await recordRbacDecision(viewer, 'GET', '/api/memories', 'permitted')).toBe(false)
    vi.restoreAllMocks()
    slowDriver()
    expect(await recordRbacDecision(viewer, 'GET', '/api/memories', 'permitted')).toBe(true)
  })
})

describe('queryAuditLog: the total of every source is a number (a lost await would concatenate a Promise)', () => {
  const SOURCES = ['config', 'idea', 'store', 'diary', 'agent', 'hook'] as const

  async function seedOneRowPerSource() {
    await logConfigChange('some.key', 'old', 'new', 'actor-a')
    await seedDbx(dbx).run("INSERT INTO idea_box (id, title, source, created_at, updated_at, tenant_id) VALUES ('i', 'i', 'test', ?, ?, 'default') ON CONFLICT DO NOTHING", NOW, NOW) // the parent: idea_status_log has a foreign key
    await seedDbx(dbx).run("INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, created_at) VALUES ('i', NULL, 'new', 'u', ?)", NOW)
    await logStoreFileEvent('dir/file.md', 'create', 0, 12, 'agent-a', 'tenant-a')
    await dbx.run("INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES ('agent-a', '2026-10-28', 'c', ?)", NOW)
    await dbx.run("INSERT INTO memories (chat_id, agent_id, content, sector, category, keywords, created_at, accessed_at) VALUES ('chat-a', 'agent-a', 'm', 'semantic', 'warm', 'k', ?, ?)", NOW, NOW)
    await writeAgentAuditLog({ agent_id: 'agent-a', entity: 'agent', action: 'create', entity_id: 'x' })
    await insertHookAuditLog({ agent_id: 'agent-a', hook_type: 'PreToolUse', verdict: 'allow' })
  }

  // the diary source reads two tables (daily_logs and memories)
  it.each(SOURCES)('%s: total is the row count as a number and every row comes back', async (source) => {
    await seedOneRowPerSource()
    const expected = source === 'diary' ? 2 : 1
    const res = await queryAuditLog({ sources: [source], limit: 10 })
    expect(res.total).toBe(expected)
    expect(res.entries).toHaveLength(expected)
  })

  it('all sources together: total is the sum', async () => {
    await seedOneRowPerSource()
    const res = await queryAuditLog({ sources: [], limit: 50 })
    expect(res.total).toBe(7)
    expect(res.entries).toHaveLength(7)
  })
})

describe('prune statements: a failure of any one statement reaches the caller', () => {
  /** The driver fails only the statement that starts with `prefix`, in the facade and in a transaction; every other statement runs. */
  function failOnly(prefix: string) {
    const fail = (sql: string): Promise<void> =>
      sql.trimStart().startsWith(prefix) ? Promise.reject(new Error('statement down')) : Promise.resolve()
    interceptTxStatements(fail)
    const real = dbx.run.bind(dbx)
    return vi.spyOn(dbx, 'run').mockImplementation(async (sql: string, ...params: unknown[]) => {
      await fail(sql)
      return real(sql, ...params)
    })
  }

  it.each([
    'DELETE FROM config_change_log', 'DELETE FROM idea_status_log', 'DELETE FROM store_file_audit',
    'DELETE FROM agent_audit_log', 'DELETE FROM hook_audit_log', 'DELETE FROM otel_spans',
  ])('pruneAuditLogs rejects when `%s` fails', async (prefix) => {
    failOnly(prefix)
    await expect(pruneAuditLogs()).rejects.toThrow('statement down')
  })

  it('pruneHookAuditLog rejects when its DELETE fails', async () => {
    failOnly('DELETE FROM hook_audit_log')
    await expect(pruneHookAuditLog()).rejects.toThrow('statement down')
  })

  it.each([
    'INSERT INTO token_usage_daily', 'INSERT INTO token_usage_monthly', 'DELETE FROM token_usage WHERE',
    'DELETE FROM token_usage_daily', 'DELETE FROM token_usage_monthly',
  ])('pruneTokenUsage rejects when `%s` fails', async (prefix) => {
    failOnly(prefix)
    await expect(pruneTokenUsage()).rejects.toThrow('statement down')
  })
})
