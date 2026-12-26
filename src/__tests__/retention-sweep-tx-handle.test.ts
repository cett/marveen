// The retention sweep (pruneAuditLogs) and the manual hook-audit prune (pruneHookAuditLogJournaled) run their deletes AND
// the journal row in one transaction ("no deletion without its record, no record without the deletion"). On SQLite a
// call on the facade inside the transaction body lands in the same transaction anyway (one connection), so the
// behaviour alone cannot tell a statement on the transaction handle from one on the facade. On PostgreSQL the facade
// call would be another connection and another transaction. This test therefore watches the facade itself: inside a
// transaction body NOTHING may reach it (a plain facade call there is refused by PostgreSQL's strict rule, and the watch
// records the refusal). Plus the atomicity that rests on it.
//
// Privacy: neutral fixtures only (agent-a, key-a).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ambientInTx, useTestDb, watchStrictFacadeCalls, type StrictFacadeWatch } from './helpers/with-test-db.js'
import { refuseWrite } from './helpers/refuse-write.js'
import { dbx, pruneAuditLogs, pruneHookAuditLogJournaled, writeAgentAuditLog } from '../db.js'

useTestDb()

const DAY = 86400
const nowSec = () => Math.floor(Date.now() / 1000)
// Older than every window (the audit window is 90 days, the span window 30).
const VERY_OLD = () => nowSec() - 400 * DAY

let strict: StrictFacadeWatch | undefined

/** Watch the facade from here on: every plain call made inside a transaction body is recorded. */
function watchFacade(): StrictFacadeWatch {
  strict?.restore()
  strict = watchStrictFacadeCalls()
  return strict
}
/** The plain facade calls made inside a transaction body since the watch started (each one was refused). */
const insideTx = () => strict?.calls() ?? []

async function count(table: string): Promise<number> {
  return ((await dbx.get(`SELECT COUNT(*) AS n FROM ${table}`)) as { n: number }).n
}
async function seedOldRows(): Promise<void> {
  await dbx.run("INSERT INTO config_change_log (key, old_value, new_value, actor, created_at) VALUES ('key-a', '1', '2', 'agent-a', ?)", VERY_OLD())
  await dbx.run("INSERT INTO hook_audit_log (ts, hook_type, verdict) VALUES (?, 'Stop', 'allow')", VERY_OLD())
}
/** The next journal row cannot be written: an INSERT of a retention_prune row aborts. */
async function breakTheJournal(): Promise<void> {
  await refuseWrite(dbx, { name: 'no_prune_journal', table: 'agent_audit_log', message: 'journal write refused', when: { column: 'action', equals: 'retention_prune' } })
}
const journalRows = async () => ((await dbx.get("SELECT COUNT(*) AS n FROM agent_audit_log WHERE action = 'retention_prune'")) as { n: number }).n

beforeEach(() => { vi.restoreAllMocks() })
afterEach(() => { vi.restoreAllMocks() })

describe('the harness', () => {
  it('sees a facade call made while a transaction is open (so zero below is not an empty claim)', async () => {
    watchFacade()
    await ambientInTx(() => dbx.tx(async () => { await dbx.run('SELECT 1') }))
    // the refusal of the strict rule is what the watch records; the outer dbx.tx that re-throws the same error is not counted twice
    expect(insideTx()).toEqual([{ op: 'run', sql: 'SELECT 1' }])
  })

  it('sees a facade call made outside a transaction as outside', async () => {
    watchFacade()
    // a call outside a transaction is not refused: it reaches the database and the watch records nothing
    expect(await dbx.get('SELECT 1 AS n')).toEqual({ n: 1 })
    expect(insideTx()).toHaveLength(0)
  })
})

describe('pruneAuditLogs: every statement of the sweep transaction goes through the transaction handle', () => {
  it('no call reaches the facade while the transaction is open, and the sweep still deletes and journals', async () => {
    await seedOldRows()
    watchFacade()
    const result = await pruneAuditLogs()
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(result.deleted.config_change_log).toBe(1)
    expect(result.deleted.hook_audit_log).toBe(1)
    expect(await journalRows()).toBe(1)
  })

  it('when the journal row cannot be written the deletes roll back with it', async () => {
    await seedOldRows()
    await breakTheJournal()
    await expect(pruneAuditLogs()).rejects.toThrow('journal write refused')
    expect(await count('config_change_log')).toBe(1)
    expect(await count('hook_audit_log')).toBe(1)
    expect(await journalRows()).toBe(0)
  })
})

describe('pruneHookAuditLogJournaled: the same proof for the manual prune', () => {
  it('no call reaches the facade while the transaction is open, and the prune still deletes and journals', async () => {
    await seedOldRows()
    watchFacade()
    const removed = await pruneHookAuditLogJournaled(30 * DAY, { agentId: 'agent-a' })
    expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    expect(removed).toBe(1)
    expect(await count('hook_audit_log')).toBe(0)
    expect(await count('config_change_log')).toBe(1) // the manual prune touches the hook log only
    expect(await journalRows()).toBe(1)
  })

  it('when the journal row cannot be written the delete rolls back with it', async () => {
    await seedOldRows()
    await breakTheJournal()
    await expect(pruneHookAuditLogJournaled(30 * DAY, { agentId: 'agent-a' })).rejects.toThrow('journal write refused')
    expect(await count('hook_audit_log')).toBe(1)
    expect(await journalRows()).toBe(0)
  })
})

describe('writeAgentAuditLog keeps its default for every other caller', () => {
  it('without a handle it writes on the facade, exactly as before', async () => {
    const run = vi.spyOn(dbx, 'run') // a call-through spy: the write reaches the facade, outside any transaction
    await writeAgentAuditLog({ agent_id: 'agent-a', entity: 'system', action: 'create', tenant_id: null })
    const inserts = run.mock.calls.filter((c) => String(c[0]).startsWith('INSERT INTO agent_audit_log'))
    expect(inserts).toHaveLength(1)
    expect(await count('agent_audit_log')).toBe(1)
  })

  it('with a handle it writes on that handle and not on the facade', async () => {
    await dbx.tx(async (tx) => {
      watchFacade()
      await writeAgentAuditLog({ agent_id: 'agent-a', entity: 'system', action: 'create', tenant_id: null }, tx)
      expect(insideTx(), JSON.stringify(insideTx())).toHaveLength(0)
    })
    expect(await count('agent_audit_log')).toBe(1)
  })
})
