// The schema snapshot of the PostgreSQL side, against a committed fixture (src/__tests__/fixtures/pg-schema-snapshot.pg16.txt).
// `npm run test:pg`. The snapshot (helpers/pg-schema-snapshot.ts) is the whole public schema and the app helper schema as
// PostgreSQL 16 renders them after the baseline and migrations-pg have run: columns, constraints, indexes, triggers,
// row-level security, policies, the app role's table privileges, relations by relkind and functions by a hash of their body.
// It has NO exception list: a full-text column, a GIN index, approvals_decision_guard and the not-blank CHECK are lines like
// any other, and no SQLite database is read here.
//
// REGENERATION. A migration in src/migrations-pg changes the schema, so the fixture goes red until it is regenerated. That is
// a permanent mode of this file, not a one-off: with PG_SCHEMA_SNAPSHOT_UPDATE=1 the file writes the fixture from the live
// database before the cells run. Run it on a throwaway server, then review the diff of the fixture: every changed line must be
// a change the migration made.
//   bash scripts/pg-test-cluster.sh run -- env PG_SCHEMA_SNAPSHOT_UPDATE=1 npx vitest run --config vitest.pg.config.ts src/__tests__/pg/schema-snapshot.pg.test.ts
// The mode is refused when CI is set: CI only reads the fixture, it never writes it.
//
// The mutants below are DDL changes made inside a transaction that is rolled back, on the owner's connection to a clone of
// the real database. Each one must turn the snapshot red, and the mutants that touch a rule also turn that rule's cell red.
// They carry no sha256 pin: the snapshot and the rule cells are the guard.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import pg from 'pg'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { PG_TEST_APP_ROLE } from '../helpers/pg-app-role.js'
import { diffSnapshot, parseSnapshotFixture, schemaSnapshot } from '../helpers/pg-schema-snapshot.js'

const FIXTURE = fileURLToPath(new URL('../fixtures/pg-schema-snapshot.pg16.txt', import.meta.url))
const UPDATE = process.env.PG_SCHEMA_SNAPSHOT_UPDATE === '1'
if (UPDATE && process.env.CI) {
  throw new Error('PG_SCHEMA_SNAPSHOT_UPDATE=1 is refused when CI is set: the fixture is written locally and committed, CI only reads it')
}

// ── the canonical rule texts (pg_policies.qual, and with_check, which is the same text, as PostgreSQL 16 prints them) ───
// TENANT_TEXT: the tenant_isolation policy of the 36 tenant tables of migration 0009. PRIVILEGED_TEXT: the privileged_only policy
// of the 16 D2 tables. Two tenant_isolation policies have a text of their own and are NOT the canonical one:
//  - skills and skill_revisions (the global-skill rule): excluded from the canonical check, their text stays in the snapshot;
//  - dashboard_users: its tenant clause also refuses the admin role (migration 0009), so its text is pinned here, on its own.
const TENANT_TEXT = '((tenant_id = ( SELECT app.tenant() AS tenant)) OR ( SELECT app.privileged() AS privileged))'
const DASHBOARD_USERS_TENANT_TEXT = "(((tenant_id = ( SELECT app.tenant() AS tenant)) AND (role <> 'admin'::text)) OR ( SELECT app.privileged() AS privileged))"
const PRIVILEGED_TEXT = '( SELECT app.privileged() AS privileged)'
const SKILL_TENANT_TABLES = ['skills', 'skill_revisions']

// ── the fixture and the live snapshot ──────────────────────────────────────────────────────────────────────────────
let db: PgTestDb
let probe: pg.Client
let live: string[]
let fixture: string[]

beforeAll(async () => {
  db = await createPgTestDb()
  probe = new pg.Client({ connectionString: db.url })
  await probe.connect()
  live = await schemaSnapshot(probe, PG_TEST_APP_ROLE)
  if (UPDATE) {
    const v = (await probe.query("SELECT current_setting('server_version_num')::int / 10000 AS major")).rows[0] as { major: number }
    writeFileSync(FIXTURE, [
      `# PostgreSQL schema snapshot, rendered by PostgreSQL major ${v.major} from src/migrations-pg (baseline and migrations).`,
      '# One line per schema fact (src/__tests__/helpers/pg-schema-snapshot.ts). No exception list: a PG-only object is a line too.',
      '# Regenerate after a new migration, locally, and review the diff; CI only reads this file:',
      '#   bash scripts/pg-test-cluster.sh run -- env PG_SCHEMA_SNAPSHOT_UPDATE=1 npx vitest run --config vitest.pg.config.ts src/__tests__/pg/schema-snapshot.pg.test.ts',
      ...live,
      '',
    ].join('\n'))
  }
  fixture = parseSnapshotFixture(readFileSync(FIXTURE, 'utf8'))
}, 60000)

afterAll(async () => {
  if (probe) await probe.end()
  if (db) await db.close()
})

/** Runs `fn` on the owner's connection inside a transaction that is always rolled back, after `sql` has changed the database. */
async function underChange<T>(sql: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.ownerPool.connect()
  try {
    await c.query('BEGIN')
    await c.query(sql)
    return await fn(c)
  } finally {
    await c.query('ROLLBACK').catch(() => undefined)
    c.release()
  }
}

// ── the three rule cells: they do not read the fixture, so a regenerated fixture cannot launder a rule ────────────

/** tenant_isolation and privileged_only policies that differ from their canonical text, one string per difference. */
async function policyViolations(c: pg.ClientBase): Promise<string[]> {
  const out: string[] = []
  const r = await c.query(`
    SELECT tablename, policyname, qual, with_check FROM pg_policies
     WHERE schemaname = 'public' AND policyname IN ('tenant_isolation', 'privileged_only')
     ORDER BY tablename, policyname`)
  for (const p of r.rows as { tablename: string; policyname: string; qual: string | null; with_check: string | null }[]) {
    let want: string
    if (p.policyname === 'privileged_only') want = PRIVILEGED_TEXT
    else if (SKILL_TENANT_TABLES.includes(p.tablename)) continue
    else if (p.tablename === 'dashboard_users') want = DASHBOARD_USERS_TENANT_TEXT
    else want = TENANT_TEXT
    if (p.qual !== want) out.push(`${p.tablename}.${p.policyname} USING ${p.qual}`)
    if (p.with_check !== want) out.push(`${p.tablename}.${p.policyname} WITH CHECK ${p.with_check}`)
  }
  return out
}

/** Relations of kind view, materialized view or foreign table in public: none is allowed. */
async function relkindViolations(c: pg.ClientBase): Promise<string[]> {
  const r = await c.query(`
    SELECT relname, relkind FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind IN ('v', 'm', 'f') ORDER BY relname`)
  return (r.rows as { relname: string; relkind: string }[]).map((x) => `${x.relname} kind=${x.relkind}`)
}

/** Tables and partitioned parents of public without row-level security enabled AND forced. */
async function rlsViolations(c: pg.ClientBase): Promise<string[]> {
  const r = await c.query(`
    SELECT relname, relkind FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT (relrowsecurity AND relforcerowsecurity)
     ORDER BY relname`)
  return (r.rows as { relname: string; relkind: string }[]).map((x) => `${x.relname} kind=${x.relkind}`)
}

// ── the cells ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('the schema snapshot against the committed fixture', () => {
  it('the database is PostgreSQL 16, the major the fixture is rendered by', async () => {
    const r = await probe.query('SHOW server_version_num')
    const n = Number((r.rows[0] as { server_version_num: string }).server_version_num)
    expect(n >= 160000 && n < 170000, `server_version_num ${n}`).toBe(true)
  })

  it('the live schema equals the fixture, line for line, in both directions', () => {
    expect(diffSnapshot(fixture, live)).toEqual([])
  })

  it('the fixture covers the PostgreSQL-only objects too: no exception list hides them', () => {
    const has = (prefix: string): boolean => fixture.some((l) => l.startsWith(prefix))
    for (const t of ['memories', 'artifacts', 'workspace_docs']) expect(has(`column ${t}.fts `), `${t}.fts`).toBe(true)
    for (const i of ['memories_fts_gin', 'artifacts_fts_gin', 'workspace_docs_fts_gin']) expect(has(`index ${i} `), i).toBe(true)
    expect(has('trigger approvals_decision_guard on approvals '), 'approvals_decision_guard').toBe(true)
    expect(fixture.some((l) => l.startsWith('constraint memories ') && l.includes('btrim(content')), 'not-blank CHECK').toBe(true)
  })

  it('the control: a dropped index and an extra table are both reported, each by its name', async () => {
    const diff = await underChange(
      'DROP INDEX memories_fts_gin; CREATE TABLE snapshot_control_extra (id bigint PRIMARY KEY)',
      async (c) => diffSnapshot(fixture, await schemaSnapshot(c, PG_TEST_APP_ROLE)),
    )
    expect(diff.some((l) => l.startsWith('- index memories_fts_gin ')), 'dropped index').toBe(true)
    expect(diff.some((l) => l.startsWith('+ relation snapshot_control_extra kind=r ')), 'extra table').toBe(true)
    expect(diff.every((l) => l.startsWith('- ') || l.startsWith('+ ')), 'every line is a signed difference').toBe(true)
  })

  it('the rules: every tenant_isolation and privileged_only policy carries the canonical text (skills and skill_revisions excepted)', async () => {
    expect(await policyViolations(probe)).toEqual([])
  })

  it('the rules: no view, materialized view or foreign table in public', async () => {
    expect(await relkindViolations(probe)).toEqual([])
  })

  it('the rules: every table and partitioned parent in public has row-level security ENABLED and FORCED', async () => {
    expect(await rlsViolations(probe)).toEqual([])
  })
})

// ── mutants: each one is red in the snapshot; the rule mutants are red in their rule too ─────────────────────────────

// `line` is the signed difference the mutant must produce: a red cell for some other reason would not count.
interface Mutant { name: string; sql: string; line: string; rule?: 'policy' | 'relkind' | 'rls' }

const MUTANTS: Mutant[] = [
  { name: 'a dropped CHECK (the memories not-blank CHECK)', sql: 'ALTER TABLE memories DROP CONSTRAINT memories_content_check', line: '- constraint memories memories_content_check ' },
  { name: 'a dropped trigger (approvals_decision_guard)', sql: 'DROP TRIGGER approvals_decision_guard ON approvals', line: '- trigger approvals_decision_guard on approvals ' },
  {
    name: 'a disabled trigger (approvals_decision_guard, the definition unchanged)',
    sql: 'ALTER TABLE approvals DISABLE TRIGGER approvals_decision_guard',
    line: '- trigger approvals_decision_guard on approvals ',
  },
  {
    name: 'an emptied trigger function (approvals_decision_guard body)',
    sql: 'CREATE OR REPLACE FUNCTION approvals_decision_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
    line: '- function public.approvals_decision_guard() ',
  },
  {
    name: 'a policy with the right name and USING (true)',
    sql: 'ALTER POLICY tenant_isolation ON kanban_cards USING (true)',
    line: '- policy kanban_cards tenant_isolation ',
    rule: 'policy',
  },
  { name: 'a materialized view in public', sql: 'CREATE MATERIALIZED VIEW mutant_matview AS SELECT 1 AS x', line: '+ relation mutant_matview kind=m ', rule: 'relkind' },
  {
    name: 'a partitioned parent without row-level security',
    sql: 'CREATE TABLE mutant_part_parent (id bigint NOT NULL, tenant_id text NOT NULL) PARTITION BY LIST (tenant_id)',
    line: '+ relation mutant_part_parent kind=p rls=off ',
    rule: 'rls',
  },
]

describe('the mutants are red', () => {
  it.each(MUTANTS)('$name turns the snapshot red, on its own line', async (m) => {
    const diff = await underChange(m.sql, async (c) => diffSnapshot(fixture, await schemaSnapshot(c, PG_TEST_APP_ROLE)))
    expect(diff.some((l) => l.startsWith(m.line)), `expected a line starting "${m.line}", got ${diff.length} lines`).toBe(true)
  })

  it.each(MUTANTS.filter((m) => m.rule))('$name turns its rule cell red', async (m) => {
    const rules = { policy: policyViolations, relkind: relkindViolations, rls: rlsViolations }
    const found = await underChange(m.sql, (c) => rules[m.rule!](c))
    expect(found.length, `rule ${m.rule}`).toBeGreaterThan(0)
  })
})
