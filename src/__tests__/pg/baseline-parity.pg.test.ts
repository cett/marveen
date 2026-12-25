// The behaviour the PostgreSQL baseline's CHECKs and triggers were ported for, on a database built from the baseline. The schema
// shape is the snapshot (schema-snapshot.pg.test.ts); the memories not-blank CHECK sweep is in memories-blank-check.pg.test.ts.
// The SQLite comparison and its mutants were removed with the SQLite migration chain. Runs through `npm run test:pg` against a
// throwaway server (MARVEEN_PG_TEST_URL). Every case is a change run inside a transaction that is rolled back.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let db: PgTestDb
let probe: pg.Client

beforeAll(async () => {
  db = await createPgTestDb()
  probe = new pg.Client({ connectionString: db.url })
  await probe.connect()
  // The row-level-security policies of 0009 are not part of these cells, and PostgreSQL refuses a type change of a column a
  // policy names. They are dropped in this throwaway clone; the policies have their own catalog and shape cells.
  await probe.query(`DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT policyname, tablename FROM pg_policies WHERE schemaname = 'public' LOOP
      EXECUTE format('DROP POLICY %I ON %I', r.policyname, r.tablename);
    END LOOP; END $$`)
}, 60000)

afterAll(async () => {
  if (probe) await probe.end()
  if (db) await db.close()
})

// ── behaviour the CHECKs and triggers were ported for ───────────────────────

const ZWSP = String.fromCharCode(0x200b)
const NBSP = String.fromCharCode(0x00a0)
const BOM = String.fromCharCode(0xfeff)
const BLANKS: Record<string, string> = {
  empty: '',
  spaces: '   ',
  'tab and newlines': '\t\r\n \n',
  'no-break space': NBSP,
  'zero width space': ZWSP,
  'zero width run': ZWSP.repeat(5) + String.fromCharCode(0x200d),
  'byte order mark': BOM,
  'mixed whitespace and invisible': ` ${ZWSP}\n${NBSP}${BOM}`,
}

async function sqlstate(c: pg.ClientBase, text: string, values: unknown[] = []): Promise<string | null> {
  await c.query('BEGIN')
  try {
    await c.query(text, values)
    return null
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown'
  } finally {
    await c.query('ROLLBACK')
  }
}

const INSERT_MEMORY = "INSERT INTO memories (chat_id, sector, agent_id, category, content, tenant_id, created_at, accessed_at) VALUES ('c', 'semantic', 'agent-a', 'warm', $1, 'default', 1, 1)"

describe('PG twins of the SQLite behaviour', () => {
  it.each(Object.entries(BLANKS))('memories: a blank content (%s) is refused on insert and on update, a visible one is not', async (_name, text) => {
    expect(await sqlstate(probe, INSERT_MEMORY, [text])).toBe('23514')
    await probe.query('BEGIN')
    try {
      await probe.query(INSERT_MEMORY, ['x'])
      expect(await sqlstate2(probe, 'UPDATE memories SET content = $1', [text])).toBe('23514')
      expect(await sqlstate2(probe, 'UPDATE memories SET content = $1', [`${ZWSP}x${NBSP}`])).toBeNull()
    } finally {
      await probe.query('ROLLBACK')
    }
    expect(await sqlstate(probe, INSERT_MEMORY, ['x'])).toBeNull()
  })

  it('flag columns take 0 and 1 and nothing else', async () => {
    const base = "INSERT INTO memories (chat_id, sector, agent_id, category, content, tenant_id, created_at, accessed_at, auto_generated) VALUES ('c', 'semantic', 'agent-a', 'warm', 'x', 'default', 1, 1, $1)"
    expect(await sqlstate(probe, base, [0])).toBeNull()
    expect(await sqlstate(probe, base, [1])).toBeNull()
    expect(await sqlstate(probe, base, [2])).toBe('23514')
    expect(await sqlstate(probe, base, [-1])).toBe('23514')
  })

  it('agent_messages: closing a message as delivered without a timestamp is repaired, as the SQLite trigger does', async () => {
    await probe.query('BEGIN')
    try {
      await probe.query("INSERT INTO agent_messages (from_agent, to_agent, content, created_at) VALUES ('agent-a', 'agent-b', 'm', 1)")
      await probe.query("UPDATE agent_messages SET status = 'delivered'")
      const r = await probe.query('SELECT delivered_at, result FROM agent_messages')
      const row = r.rows[0] as { delivered_at: string; result: string }
      expect(Number(row.delivered_at)).toBeGreaterThan(1_700_000_000)
      expect(row.result).toBe('closed-without-delivery')
      // a delivery that carries its own timestamp and result is left alone
      await probe.query("INSERT INTO agent_messages (from_agent, to_agent, content, created_at) VALUES ('agent-a', 'agent-b', 'n', 1)")
      await probe.query("UPDATE agent_messages SET status = 'delivered', delivered_at = 7, result = 'ok' WHERE content = 'n'")
      const own = await probe.query("SELECT delivered_at, result FROM agent_messages WHERE content = 'n'")
      expect(own.rows[0]).toEqual({ delivered_at: '7', result: 'ok' })
    } finally {
      await probe.query('ROLLBACK')
    }
  })

  it('kanban_cards: a status change bumps updated_at unless the caller moved it, and seq runs in insertion order', async () => {
    await probe.query('BEGIN')
    try {
      await probe.query("INSERT INTO kanban_cards (id, title, created_at, updated_at) VALUES ('k1', 't1', 100, 100), ('k2', 't2', 100, 100), ('k3', 't3', 100, 100)")
      await probe.query("UPDATE kanban_cards SET status = 'done' WHERE id = 'k1'")
      await probe.query("UPDATE kanban_cards SET status = 'done', updated_at = 150 WHERE id = 'k2'")
      await probe.query("UPDATE kanban_cards SET title = 't3b' WHERE id = 'k3'")
      const r = await probe.query('SELECT id, seq, updated_at FROM kanban_cards ORDER BY seq')
      const rows = r.rows as { id: string; seq: string; updated_at: string }[]
      expect(rows.map((x) => x.id)).toEqual(['k1', 'k2', 'k3'])
      expect(rows.map((x) => Number(x.seq))).toEqual([1, 2, 3])
      expect(Number(rows[0].updated_at)).toBeGreaterThan(1_700_000_000)
      expect(Number(rows[1].updated_at)).toBe(150)
      expect(Number(rows[2].updated_at)).toBe(100)
      // a seq is never reused, even after a delete
      await probe.query("DELETE FROM kanban_cards WHERE id = 'k3'")
      await probe.query("INSERT INTO kanban_cards (id, title, created_at, updated_at) VALUES ('k4', 't4', 1, 1)")
      const s = await probe.query("SELECT seq FROM kanban_cards WHERE id = 'k4'")
      expect(Number((s.rows[0] as { seq: string }).seq)).toBe(4)
    } finally {
      await probe.query('ROLLBACK')
    }
  })

  it('otel_spans: seq is the insertion order (the stand-in for the SQLite rowid), kept by an upsert and never reused', async () => {
    await probe.query('BEGIN')
    try {
      // inserted out of start_ms order on purpose: seq follows the insertion, not the time
      await probe.query("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms) VALUES ('t1', 's1', 'agent-a', 'tool.x', 300), ('t1', 's2', 'agent-a', 'tool.y', 100), ('t1', 's3', 'agent-a', 'tool.z', 200)")
      await probe.query("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms, status) VALUES ('t1', 's1', 'agent-a', 'tool.x', 300, 'ok') ON CONFLICT (trace_id, span_id) DO UPDATE SET status = excluded.status")
      const r = await probe.query('SELECT span_id, seq FROM otel_spans ORDER BY seq')
      const rows = r.rows as { span_id: string; seq: string }[]
      expect(rows.map((x) => x.span_id)).toEqual(['s1', 's2', 's3'])
      expect(rows.map((x) => Number(x.seq))).toEqual([1, 2, 3])
      await probe.query("DELETE FROM otel_spans WHERE span_id = 's3'")
      await probe.query("INSERT INTO otel_spans (trace_id, span_id, agent_id, operation, start_ms) VALUES ('t1', 's4', 'agent-a', 'tool.w', 1)")
      const s = await probe.query("SELECT seq FROM otel_spans WHERE span_id = 's4'")
      // later than every earlier row, not "exactly 4": an upsert that hits the conflict has already drawn a number, so
      // the sequence has gaps (only the order matters to the reader)
      expect(Number((s.rows[0] as { seq: string }).seq)).toBeGreaterThan(3)
    } finally {
      await probe.query('ROLLBACK')
    }
  })

  it('artifacts: updated_at is bumped on every update, even one that sets it, as the SQLite trigger does', async () => {
    await probe.query('BEGIN')
    try {
      await probe.query("INSERT INTO artifacts (agent_id, title, kind, content) VALUES ('agent-a', 't', 'text', '\\x00')")
      await probe.query("UPDATE artifacts SET title = 'u', updated_at = 5")
      const r = await probe.query('SELECT updated_at, length(id) AS idlen FROM artifacts')
      const row = r.rows[0] as { updated_at: string; idlen: number }
      expect(Number(row.updated_at)).toBeGreaterThan(1_700_000_000)
      expect(row.idlen).toBe(36)
    } finally {
      await probe.query('ROLLBACK')
    }
  })

  it('homoglyph findings: a Cyrillic look-alike in a card title or a comment is recorded, Latin text is not', async () => {
    await probe.query('BEGIN')
    try {
      await probe.query("INSERT INTO kanban_cards (id, title, created_at, updated_at) VALUES ('h1', $1, 1, 1), ('h2', 'plain', 1, 1)", [`p${String.fromCharCode(0x0430)}y`])
      await probe.query("INSERT INTO kanban_comments (card_id, author, content, created_at) VALUES ('h2', 'agent-a', $1, 1), ('h2', 'agent-a', 'plain', 1)", [`${String.fromCharCode(0x043e)}k`])
      const r = await probe.query('SELECT src_table, src_id FROM homoglyph_findings ORDER BY src_table')
      expect((r.rows as { src_table: string; src_id: string }[]).map((x) => x.src_table)).toEqual(['kanban_cards', 'kanban_comments'])
      expect((r.rows[0] as { src_id: string }).src_id).toBe('h1')
    } finally {
      await probe.query('ROLLBACK')
    }
  })

  it('dashboard_users: the username is unique regardless of case, as COLLATE NOCASE made it', async () => {
    await probe.query('BEGIN')
    try {
      const ins = "INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES ($1, 'h', 1, 1)"
      await probe.query(ins, ['Agent-A'])
      expect(await sqlstate2(probe, ins, ['agent-a'])).toBe('23505')
      expect(await sqlstate2(probe, ins, ['agent-b'])).toBeNull()
    } finally {
      await probe.query('ROLLBACK')
    }
  })

  // P45, an ACCEPTED divergence (docs/db-facade.md, "Accepted divergences"): SQLite's COLLATE NOCASE folds ASCII only, lower() of a
  // UTF-8 server folds a non-ASCII letter too, so a second spelling that differs only in the case of such a letter is refused here
  // and accepted on SQLite (the SQLite half was pinned in db-username-case-divergence.test.ts, removed with the SQLite engine). PG is the target engine and the
  // better behavior; nothing is changed. The precondition is asserted, not assumed: a server with a C ctype would not fold.
  it('dashboard_users: a non-ASCII username folds by lower() on PostgreSQL (SQLite does not): the second spelling is refused', async () => {
    const folds = await probe.query('SELECT lower($1::text) = $2::text AS folds', ['É', 'é'])
    expect((folds.rows[0] as { folds: boolean }).folds, 'the test server needs a UTF-8 ctype (the CI container and a local en_US.UTF-8 server have one)').toBe(true)
    await probe.query('BEGIN')
    try {
      const ins = "INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES ($1, 'h', 1, 1)"
      await probe.query(ins, ['Émile']) // E acute, capital
      expect(await sqlstate2(probe, ins, ['émile'])).toBe('23505') // e acute, small: SQLite accepts it
      expect(await sqlstate2(probe, ins, ['émila'])).toBeNull()
    } finally {
      await probe.query('ROLLBACK')
    }
  })
})

/** Like sqlstate, but inside the caller's transaction: a savepoint keeps one failed statement from aborting it. */
async function sqlstate2(c: pg.ClientBase, text: string, values: unknown[] = []): Promise<string | null> {
  await c.query('SAVEPOINT s2')
  try {
    await c.query(text, values)
    await c.query('RELEASE SAVEPOINT s2')
    return null
  } catch (err) {
    await c.query('ROLLBACK TO SAVEPOINT s2')
    return (err as { code?: string }).code ?? 'unknown'
  }
}
