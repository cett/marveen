// The catalog comparison on PostgreSQL (`npm run test:pg:local`, or MARVEEN_PG_TEST_URL on a throwaway server).
//
// Two databases get the whole migration chain applied (A and B: the same chain, applied twice, not copied). Then:
//   - A = B: every section is the same, and no section is empty unless it is declared empty;
//   - forward controls: a policy, a grant, a column default and a seed row removed from a copy of B: each one red, and
//     the report names the object;
//   - reverse controls: an extra table, an extra grant and a seed row that exists only in B (in a table that is empty in
//     A): each one red;
//   - partitions: a month boundary (December on A, January on B) is the same, an extra partition on B is red;
//   - the reading is read-only, the command line keeps the password out of its output, and a wrong password is reported
//     without the password or the URL;
//   - catalog-only (--catalog-only): a role with no SELECT on any table compares the catalogs and reads no row; its run
//     is not a full match (exit 3); a role without the sequence SELECT is refused; the raw password (not the URL form)
//     is in no output.
// Every control runs on its own copy of B, so one control cannot hide another.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { pgTestUrl } from '../../src/__tests__/helpers/pg-test-db.js'
import { compareDatabases } from '../pg-catalog-compare.js'
import { readDatabase } from '../pg-catalog-compare/queries.js'
import { EXPECTED_EMPTY, SECTIONS, type CompareReport, type SectionName } from '../pg-catalog-compare/compare.js'
import { adminQuery, cloneDb, createChainDb, dropAll, withDatabase } from './pg-catalog-compare.helpers.js'

const ADMIN = pgTestUrl()
// The chain against the chain has no differences to declare: the CLI cells read this empty map, not the shipped one.
const EMPTY_MAP = fileURLToPath(new URL('./pg-catalog-compare.empty-map.json', import.meta.url))
const REAL_PASSWORD = decodeURIComponent(new URL(ADMIN).password)
const made: string[] = []
// Roles made by the catalog-only cells (cluster-wide): dropped after the databases, so no grant of theirs is left behind.
const probeRoles: string[] = []

const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`
const at = (db: string): string => withDatabase(ADMIN, db)

/** A SQL literal for a NOT NULL column of this type, or undefined for a type this file does not fill. */
function valueFor(typ: string): string | undefined {
  if (/^(text|character varying|character|varchar)/.test(typ)) return "''"
  if (/^(smallint|integer|bigint|numeric|real|double precision)$/.test(typ)) return '0'
  if (typ === 'boolean') return 'false'
  if (/^(timestamp|timestamp with time zone|timestamp without time zone|date)$/.test(typ)) return 'now()'
  if (/^(json|jsonb)$/.test(typ)) return `'{}'`
  if (typ === 'uuid') return 'gen_random_uuid()'
  return undefined
}

/** One statement on one database through a pg client (no shell), returning its row count. */
async function runOn(db: string, sql: string): Promise<number> {
  const c = new pg.Client({ connectionString: at(db) })
  await c.connect()
  try {
    const res = await c.query(sql)
    return res.rowCount ?? 0
  } finally {
    await c.end()
  }
}

function onlyA(report: CompareReport, section: SectionName): string[] {
  return report.sections.find((s) => s.section === section)!.onlyA.map((d) => d.key)
}
function onlyB(report: CompareReport, section: SectionName): string[] {
  return report.sections.find((s) => s.section === section)!.onlyB.map((d) => d.key)
}

let A: string
let B: string

beforeAll(async () => {
  A = await createChainDb(ADMIN, 'chain-a')
  made.push(A)
  B = await createChainDb(ADMIN, 'chain-b')
  made.push(B)
}, 60_000)

afterAll(async () => {
  await dropAll(ADMIN, made)
  for (const role of probeRoles) {
    const c = new pg.Client({ connectionString: ADMIN })
    await c.connect()
    try {
      await c.query(`DROP ROLE IF EXISTS "${role.replace(/"/g, '""')}"`)
    } finally {
      await c.end()
    }
  }
}, 60_000)

/** A fresh copy of B for one control. The copy is the test's own; it is dropped with the others. */
async function copyOfB(label: string): Promise<string> {
  const name = await cloneDb(ADMIN, B, label)
  made.push(name)
  return name
}

describe('the chain against itself', () => {
  it('A = B: every section is the same, and no section is empty unless it is declared empty', async () => {
    const c = await compareDatabases(at(A), at(B))
    expect(c.report.problems).toEqual([])
    expect(c.report.ok).toBe(true)
    for (const s of c.report.sections) {
      expect(s.onlyA.concat(s.onlyB), s.section).toEqual([])
      if (EXPECTED_EMPTY[s.section] === undefined) expect(s.countA, `section ${s.section}`).toBeGreaterThan(0)
    }
    expect(c.readOnlyA).toBe('on')
    expect(c.readOnlyB).toBe('on')
  })

  it('the declared-empty sections are really empty on the chain (a declaration that is stale fails)', async () => {
    const c = await compareDatabases(at(A), at(B))
    for (const name of Object.keys(EXPECTED_EMPTY) as SectionName[]) {
      expect(c.report.sections.find((s) => s.section === name)!.countA, name).toBe(0)
    }
    expect(c.report.sections.map((x) => x.section)).toEqual([...SECTIONS])
  })
})

describe('forward controls: something removed from B is red, and the report names it', () => {
  it('a policy removed from B', async () => {
    const b = await copyOfB('ctl-policy')
    const [pol] = await adminQuery<{ t: string; p: string }>(
      ADMIN, b, `SELECT tablename AS t, policyname AS p FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2 LIMIT 1`)
    await runOn(b, `DROP POLICY ${q(pol!.p)} ON ${q(pol!.t)}`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'policies')).toEqual([`policy public.${pol!.t}.${pol!.p}`])
    expect(onlyB(c.report, 'policies')).toEqual([])
  })

  it('a grant removed from B', async () => {
    const b = await copyOfB('ctl-grant')
    const [g] = await adminQuery<{ t: string }>(ADMIN, b, `
      SELECT c.relname AS t FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(c.relacl) AS a
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.privilege_type = 'SELECT'
         AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'fleet_app')
       ORDER BY 1 LIMIT 1`)
    await runOn(b, `REVOKE SELECT ON ${q(g!.t)} FROM fleet_app`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    const keys = onlyA(c.report, 'grants')
    expect(keys.length).toBe(1)
    expect(keys[0]!.startsWith(`grant relation public.${g!.t} SELECT to fleet_app by`)).toBe(true)
  })

  it('a column default dropped in B', async () => {
    const b = await copyOfB('ctl-default')
    const [col] = await adminQuery<{ t: string; c: string }>(ADMIN, b, `
      SELECT table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema = 'public' AND column_default IS NOT NULL AND is_identity = 'NO'
       ORDER BY 1, 2 LIMIT 1`)
    await runOn(b, `ALTER TABLE ${q(col!.t)} ALTER COLUMN ${q(col!.c)} DROP DEFAULT`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'columns')).toEqual([`column public.${col!.t}.${col!.c}`])
  })

  it('a seed row removed from B', async () => {
    const b = await copyOfB('ctl-seed')
    const tables = await adminQuery<{ t: string }>(ADMIN, b, `
      SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`)
    let picked: string | undefined
    for (const { t } of tables) {
      // a row that another table refers to cannot go (the foreign key refuses it): the next table is tried
      try {
        if ((await runOn(b, `DELETE FROM ${q(t)} WHERE ctid = (SELECT ctid FROM ${q(t)} LIMIT 1)`)) === 1) {
          picked = t
          break
        }
      } catch {
        // refused: next table
      }
    }
    expect(picked, 'a table with one deletable row').toBeDefined()
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'seed-rows')).toContain(`seed public.${picked}`)
  })
})

describe('reverse controls: something only in B is red too', () => {
  it('an extra table in B', async () => {
    const b = await copyOfB('ctl-extra-table')
    await runOn(b, 'CREATE TABLE public.catcmp_extra (id integer PRIMARY KEY)')
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyB(c.report, 'tables')).toEqual(['table public.catcmp_extra'])
  })

  it('an extra grant in B', async () => {
    const b = await copyOfB('ctl-extra-grant')
    const [t] = await adminQuery<{ t: string }>(ADMIN, b, `
      SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND NOT EXISTS (SELECT 1 FROM aclexplode(c.relacl) AS x WHERE x.grantee = 0)
       ORDER BY 1 LIMIT 1`)
    await runOn(b, `GRANT SELECT ON ${q(t!.t)} TO PUBLIC`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    const keys = onlyB(c.report, 'grants')
    expect(keys.length).toBe(1)
    expect(keys[0]!.startsWith(`grant relation public.${t!.t} SELECT to PUBLIC by`)).toBe(true)
  })

  it('a seed row only in B, in a table that is empty in A', async () => {
    const tables = await adminQuery<{ t: string }>(ADMIN, A, `
      SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`)
    const empty: string[] = []
    for (const { t } of tables) {
      const rows = await adminQuery<{ x: number }>(ADMIN, A, `SELECT 1 AS x FROM ${q(t)} LIMIT 1`)
      if (rows.length === 0) empty.push(t)
    }
    expect(empty.length, 'an empty table in A').toBeGreaterThan(0)
    const b = await copyOfB('ctl-extra-row')
    let picked: string | undefined
    for (const t of empty) {
      // every NOT NULL column without a default gets a value of its type; a table with a type not listed here is skipped
      const need = await adminQuery<{ col: string; typ: string }>(ADMIN, A, `
        SELECT a.attname AS col, format_type(a.atttypid, a.atttypmod) AS typ
          FROM pg_attribute a
         WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
           AND a.attnotnull AND a.attidentity = '' AND a.attgenerated = ''
           AND NOT EXISTS (SELECT 1 FROM pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum)
         ORDER BY a.attnum`, [`public.${q(t)}`])
      const values = need.map((n) => valueFor(n.typ))
      if (values.includes(undefined)) continue
      const cols = need.map((n) => q(n.col)).join(', ')
      const sql = need.length === 0
        ? `INSERT INTO ${q(t)} DEFAULT VALUES`
        : `INSERT INTO ${q(t)} (${cols}) VALUES (${values.join(', ')})`
      try {
        if ((await runOn(b, sql)) === 1) {
          picked = t
          break
        }
      } catch {
        // a check, a foreign key or a trigger refuses the row: next empty table
      }
    }
    expect(picked, 'an empty table in A that takes a default row').toBeDefined()
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyB(c.report, 'seed-rows')).toContain(`seed public.${picked}`)
    expect(onlyA(c.report, 'seed-rows').filter((k) => k === `seed public.${picked}`)).toEqual([])
  })
})

describe('partitions: a month boundary is no difference (rule P1)', () => {
  const PARENT = `CREATE TABLE public.catcmp_ev (id integer NOT NULL, at date NOT NULL, PRIMARY KEY (id, at)) PARTITION BY RANGE (at)`
  // the declared emptiness of `partitions` is wrong for a database that has a partition: the comparison of these cells
  // lifts it for that one section, and the first cell shows that the declaration itself is refused
  const withPartitions = { ...EXPECTED_EMPTY, partitions: undefined }

  it('December on A and January on B compare the same (the declared emptiness is refused on A)', async () => {
    const a2 = await cloneDb(ADMIN, A, 'ctl-part-a')
    made.push(a2)
    const b2 = await cloneDb(ADMIN, B, 'ctl-part-b')
    made.push(b2)
    await runOn(a2, PARENT)
    await runOn(a2, `CREATE TABLE public.catcmp_ev_2026_12 PARTITION OF public.catcmp_ev FOR VALUES FROM ('2026-12-01') TO ('2027-01-01')`)
    await runOn(b2, PARENT)
    await runOn(b2, `CREATE TABLE public.catcmp_ev_2027_01 PARTITION OF public.catcmp_ev FOR VALUES FROM ('2027-01-01') TO ('2027-02-01')`)

    const declared = await compareDatabases(at(a2), at(b2))
    expect(declared.report.ok).toBe(false)
    expect(declared.report.problems.join('\n')).toContain('section partitions is declared empty')

    const lifted = await compareDatabases(at(a2), at(b2), { expectedEmpty: withPartitions })
    expect(lifted.report.problems).toEqual([])
    expect(lifted.report.ok).toBe(true)
  })

  it('an extra partition on B is red, and the report names the normalized partition', async () => {
    const a2 = await cloneDb(ADMIN, A, 'ctl-part-a2')
    made.push(a2)
    const b3 = await cloneDb(ADMIN, B, 'ctl-part-b3')
    made.push(b3)
    await runOn(a2, PARENT)
    await runOn(a2, `CREATE TABLE public.catcmp_ev_2026_12 PARTITION OF public.catcmp_ev FOR VALUES FROM ('2026-12-01') TO ('2027-01-01')`)
    await runOn(b3, PARENT)
    await runOn(b3, `CREATE TABLE public.catcmp_ev_2027_01 PARTITION OF public.catcmp_ev FOR VALUES FROM ('2027-01-01') TO ('2027-02-01')`)
    await runOn(b3, `CREATE TABLE public.catcmp_ev_2027_02 PARTITION OF public.catcmp_ev FOR VALUES FROM ('2027-02-01') TO ('2027-03-01')`)

    const c = await compareDatabases(at(a2), at(b3), { expectedEmpty: withPartitions })
    expect(c.report.ok).toBe(false)
    const part = c.report.sections.find((s) => s.section === 'partitions')!
    expect(part.onlyA).toEqual([])
    expect(part.onlyB).toEqual([
      { key: 'partition public.catcmp_ev public.catcmp_ev_<period>', value: "FOR VALUES FROM ('<date>') TO ('<date>')", count: 1 },
    ])
  })
})

describe('function bodies (T1) and declared changes (T2)', () => {
  it('a function body changed in B is red, under the function name, on both sides', async () => {
    const b = await copyOfB('ctl-body')
    await runOn(b, `CREATE OR REPLACE FUNCTION public.fleet_artifacts_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    const name = 'function public.fleet_artifacts_updated_at()'
    expect(onlyA(c.report, 'functions').some((k) => k === name)).toBe(true)
    expect(onlyB(c.report, 'functions').some((k) => k === name)).toBe(true)
  })

  // The baseline has no default on memories.agent_id (option C), so the control ADDS one on B: A has none, B has one.
  it('a column default that A does not have, added on B: red undeclared; green with the exact declaration (A value, B value)', async () => {
    const key = 'column public.memories.agent_id'
    const aRows = (await readDatabase(at(A))).reading.columns.filter((r) => r.key === key)
    expect(aRows.length).toBe(1)
    const b = await copyOfB('ctl-default-removed')
    await runOn(b, "ALTER TABLE public.memories ALTER COLUMN agent_id SET DEFAULT 'control-agent'")
    const bRows = (await readDatabase(at(b))).reading.columns.filter((r) => r.key === key)
    expect(bRows.length).toBe(1)
    expect(bRows[0]!.value).not.toBe(aRows[0]!.value)

    const undeclared = await compareDatabases(at(A), at(b))
    expect(undeclared.report.ok).toBe(false)
    expect(onlyA(undeclared.report, 'columns')).toContain(key)

    const declared = await compareDatabases(at(A), at(b), {
      replacements: [{ section: 'columns', key, from: aRows[0]!.value, to: bRows[0]!.value, reason: 'default removed (option C)' }],
    })
    expect(declared.report.problems).toEqual([])
    expect(declared.report.ok).toBe(true)
  })
})

// Review round 1 (report/pg-catalog-compare-review): the controls the earlier cells did not have. Each one changes one
// thing on a copy of B and must be red, under the object's own key; the rename and the time column cells show the two
// rules that were changed (renames reach function text; a time column is normalized, not removed).
describe('review round 1: sequence positions, time columns, renames, and the security items', () => {
  it('a sequence position moved on B is red (sequences carry the position)', async () => {
    const [seq] = await adminQuery<{ s: string }>(ADMIN, A, `
      SELECT sequencename AS s FROM pg_sequences WHERE schemaname = 'public' AND last_value IS NOT NULL ORDER BY 1 LIMIT 1`)
    expect(seq, 'a sequence that has been called on A').toBeDefined()
    const b = await copyOfB('ctl-seq-position')
    await runOn(b, `SELECT setval('public.${seq!.s}', 1, false)`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'sequences')).toContain(`sequence public.${seq!.s}`)
  })

  it('a time column set on B is red: tenants.disabled_at is normalized, not removed', async () => {
    const b = await copyOfB('ctl-time-column')
    // disabled_at is a bigint epoch in the chain (an integer named as a time), so the value set is a number
    const changed = await runOn(b, 'UPDATE public.tenants SET disabled_at = 1')
    expect(changed, 'the default tenant row exists').toBeGreaterThan(0)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'seed-rows')).toContain('seed public.tenants')
  })

  it('a renamed function on B is red without the declared rename, green with it (renames reach the function text)', async () => {
    const b = await copyOfB('ctl-rename')
    await runOn(b, 'ALTER FUNCTION public.fleet_artifacts_updated_at() RENAME TO renamed_updated_fn')
    const undeclared = await compareDatabases(at(A), at(b))
    expect(undeclared.report.ok).toBe(false)
    const declared = await compareDatabases(at(A), at(b), {
      renames: [{ section: '*', from: 'fleet_artifacts_updated_at', to: 'renamed_updated_fn', reason: 'control: function renamed on B' }],
    })
    expect(declared.report.problems).toEqual([])
    expect(declared.report.ok).toBe(true)
  })

  it('NO FORCE row level security on B is red (tables carry force=)', async () => {
    const [t] = await adminQuery<{ t: string }>(ADMIN, A, `
      SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relforcerowsecurity ORDER BY 1 LIMIT 1`)
    expect(t, 'a table with FORCE row level security on A').toBeDefined()
    const b = await copyOfB('ctl-no-force-rls')
    await runOn(b, `ALTER TABLE ${q(t!.t)} NO FORCE ROW LEVEL SECURITY`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'tables')).toContain(`table public.${t!.t}`)
  })

  it('SECURITY DEFINER set on B is red (functions carry secdef=)', async () => {
    const [f] = await adminQuery<{ n: string; a: string }>(ADMIN, A, `
      SELECT p.proname AS n, pg_get_function_identity_arguments(p.oid) AS a FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f' AND NOT p.prosecdef
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
       ORDER BY 1, 2 LIMIT 1`)
    expect(f, 'a plain function on A').toBeDefined()
    const b = await copyOfB('ctl-secdef')
    await runOn(b, `ALTER FUNCTION public.${q(f!.n)}(${f!.a}) SECURITY DEFINER`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'functions')).toContain(`function public.${f!.n}(${f!.a})`)
  })

  it('a search_path set on B is red (functions carry config=)', async () => {
    const [f] = await adminQuery<{ n: string; a: string }>(ADMIN, A, `
      SELECT p.proname AS n, pg_get_function_identity_arguments(p.oid) AS a FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.proconfig IS NULL
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
       ORDER BY 1, 2 LIMIT 1`)
    expect(f, 'a function without a config on A').toBeDefined()
    const b = await copyOfB('ctl-search-path')
    await runOn(b, `ALTER FUNCTION public.${q(f!.n)}(${f!.a}) SET search_path = public`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'functions')).toContain(`function public.${f!.n}(${f!.a})`)
  })

  it('EXECUTE granted to PUBLIC on a function only B has is red (grants name the function and PUBLIC)', async () => {
    const b = await copyOfB('ctl-public-execute')
    await runOn(b, `CREATE FUNCTION public.catcmp_public_fn() RETURNS integer LANGUAGE sql AS 'SELECT 1'`)
    await runOn(b, 'GRANT EXECUTE ON FUNCTION public.catcmp_public_fn() TO PUBLIC')
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyB(c.report, 'grants').some((k) => k.startsWith('grant function public.catcmp_public_fn() EXECUTE to PUBLIC by'))).toBe(true)
  })

  it('a disabled user trigger on B is red (triggers carry enabled=)', async () => {
    const [tr] = await adminQuery<{ t: string; g: string }>(ADMIN, A, `
      SELECT c.relname AS t, tg.tgname AS g FROM pg_trigger tg
        JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT tg.tgisinternal AND n.nspname = 'public' ORDER BY 1, 2 LIMIT 1`)
    expect(tr, 'a user trigger on A').toBeDefined()
    const b = await copyOfB('ctl-disabled-trigger')
    await runOn(b, `ALTER TABLE ${q(tr!.t)} DISABLE TRIGGER ${q(tr!.g)}`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'triggers')).toContain(`trigger public.${tr!.t}.${tr!.g}`)
  })
})

describe('reading and the command line', () => {
  it('a wrong password is reported without the password or the URL', async () => {
    const bad = new URL(at(B))
    bad.password = 'wrong-pw-catcmp-7'
    const badUrl = bad.toString()
    let message = ''
    try {
      await compareDatabases(badUrl, at(B))
    } catch (err) {
      message = (err as Error).message
    }
    expect(message.length).toBeGreaterThan(0)
    expect(message).not.toContain('wrong-pw-catcmp-7')
    expect(message).not.toContain(badUrl)
    // The password in its URL form, not the bare word: a server error may name a user that is spelled like the
    // password (CI: the user and the password are both "postgres"), and that is not a leak.
    expect(message).not.toContain(`:${REAL_PASSWORD}@`)
  })

  it('the command line: no connection strings is exit 2', () => {
    const script = fileURLToPath(new URL('../pg-catalog-compare.ts', import.meta.url))
    const r = spawnSync('npx', ['tsx', script], {
      env: { ...process.env, CATALOG_COMPARE_A_URL: '', CATALOG_COMPARE_B_URL: '' },
      encoding: 'utf-8',
      timeout: 120_000,
    })
    expect(r.status).toBe(2)
  })

  it('the command line on A = B: exit 0, RESULT OK, and the output carries neither the password nor the URL', () => {
    expect(REAL_PASSWORD.length).toBeGreaterThan(0)
    const script = fileURLToPath(new URL('../pg-catalog-compare.ts', import.meta.url))
    const r = spawnSync('npx', ['tsx', script], {
      // an EMPTY map: this is the chain against the chain, and the shipped map declares differences that the chain does not have
      env: { ...process.env, CATALOG_COMPARE_A_URL: at(A), CATALOG_COMPARE_B_URL: at(B), CATALOG_COMPARE_RENAMES: EMPTY_MAP },
      encoding: 'utf-8',
      timeout: 120_000,
    })
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(0)
    expect(r.stdout).toContain('RESULT: OK')
    expect(out).not.toContain(`:${REAL_PASSWORD}@`)
    expect(out).not.toContain(ADMIN)
  }, 120_000)
})

// The sequence-position switch (--ignore-sequence-positions) on real catalogs, both directions. OFF by default: a moved
// position is red, in the library and on the command line. ON: the position is not compared, and the run names the sequence
// on the side that moved it (A or B) and is not a full match (exit 3). A definition is still red with the switch on.
describe('sequence-position switch on real catalogs: off by default, on lists the moved side', () => {
  const movedSequence = async (): Promise<string> => {
    const [seq] = await adminQuery<{ s: string }>(ADMIN, A, `
      SELECT sequencename AS s FROM pg_sequences WHERE schemaname = 'public' AND last_value IS NOT NULL ORDER BY 1 LIMIT 1`)
    expect(seq, 'a sequence that has been called on A').toBeDefined()
    return seq!.s
  }
  const runCli = (urlA: string, urlB: string, extra: string[] = []) => {
    const script = fileURLToPath(new URL('../pg-catalog-compare.ts', import.meta.url))
    return spawnSync('npx', ['tsx', script, ...extra], {
      env: { ...process.env, CATALOG_COMPARE_A_URL: urlA, CATALOG_COMPARE_B_URL: urlB, CATALOG_COMPARE_RENAMES: EMPTY_MAP },
      encoding: 'utf-8',
      timeout: 120_000,
    })
  }

  it('OFF (the default): a position moved on B is red in the library, and the command line exits 1 naming the sequence', async () => {
    const seq = await movedSequence()
    const b = await copyOfB('ctl-switch-off-b')
    await runOn(b, `SELECT setval('public.${seq}', 1, false)`)
    const c = await compareDatabases(at(A), at(b))
    expect(c.report.ok).toBe(false)
    expect(onlyB(c.report, 'sequences')).toContain(`sequence public.${seq}`)
    expect(c.report.positionsNotCompared).toEqual([])
    const r = runCli(at(A), at(b))
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1)
    expect(r.stdout).toContain(`public.${seq}`)
    expect(r.stdout).not.toContain('POSITIONS NOT COMPARED')
  }, 180_000)

  it('ON, moved on B: the position is not compared, the run names "B sequence", and the command line exits 3 as not a full match', async () => {
    const seq = await movedSequence()
    const b = await copyOfB('ctl-switch-on-b')
    await runOn(b, `SELECT setval('public.${seq}', 1, false)`)
    const c = await compareDatabases(at(A), at(b), { ignoreSequencePositions: true })
    expect(c.report.ok).toBe(true)
    // the switch lists every sequence row it did not compare, on both sides: the moved one is among them
    expect(c.report.positionsNotCompared).toContain(`B sequence public.${seq}`)
    expect(c.report.positionsNotCompared.every((p) => /^[AB] sequence public\./.test(p))).toBe(true)
    const r = runCli(at(A), at(b), ['--ignore-sequence-positions'])
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(3)
    expect(r.stdout).toContain(`B sequence public.${seq}`)
    expect(r.stdout).toContain('RESULT: OK, SEQUENCE POSITIONS NOT COMPARED (not a full match)')
    expect(r.stdout).not.toContain('RESULT: OK\n')
    expect(out).not.toContain(`:${REAL_PASSWORD}@`)
  }, 180_000)

  it('ON, moved on A (the copy is the first side): the run names "A sequence", so both directions are listed', async () => {
    const seq = await movedSequence()
    const a = await copyOfB('ctl-switch-on-a')
    await runOn(a, `SELECT setval('public.${seq}', 1, false)`)
    const c = await compareDatabases(at(a), at(B), { ignoreSequencePositions: true })
    expect(c.report.ok).toBe(true)
    expect(c.report.positionsNotCompared).toContain(`A sequence public.${seq}`)
    expect(c.report.positionsNotCompared.every((p) => /^[AB] sequence public\./.test(p))).toBe(true)
  }, 180_000)

  it('ON does not hide a definition: a policy removed from B stays red with the switch on', async () => {
    const seq = await movedSequence()
    const b = await copyOfB('ctl-switch-on-def')
    await runOn(b, `SELECT setval('public.${seq}', 1, false)`)
    const [pol] = await adminQuery<{ p: string; t: string }>(ADMIN, A, `
      SELECT policyname AS p, tablename AS t FROM pg_policies WHERE schemaname = 'public' ORDER BY 1 LIMIT 1`)
    expect(pol, 'a policy on A').toBeDefined()
    await runOn(b, `DROP POLICY ${q(pol!.p)} ON ${q(pol!.t)}`)
    const c = await compareDatabases(at(A), at(b), { ignoreSequencePositions: true })
    expect(c.report.ok).toBe(false)
  }, 180_000)
})

// The catalog-only switch: a role with no SELECT on any TABLE compares the catalogs and reads no table row. The sequence
// positions are read too (pg_sequence_last_value), which needs SELECT on the SEQUENCES: the probe gets that, and a second
// role without it must be refused loudly, not skipped. The probe's password is NOT its name, so the bare password is a
// real leak check here (the CI user and password are both "postgres", which is why the older checks look for the URL
// form only).
describe('catalog-only switch: no row of a user table is read', () => {
  const PROBE = `catcmp_probe_${process.pid}`
  const NOSEQ = `catcmp_noseq_${process.pid}`
  const PROBE_PW = 'catcmp-raw-pw-9d1'
  const probeUrl = (db: string, role: string = PROBE): string => {
    const u = new URL(withDatabase(ADMIN, db))
    u.username = role
    u.password = PROBE_PW
    return u.toString()
  }

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: ADMIN })
    await c.connect()
    try {
      await c.query(`CREATE ROLE ${q(PROBE)} LOGIN PASSWORD '${PROBE_PW}' NOSUPERUSER NOBYPASSRLS`)
      await c.query(`CREATE ROLE ${q(NOSEQ)} LOGIN PASSWORD '${PROBE_PW}' NOSUPERUSER NOBYPASSRLS`)
    } finally {
      await c.end()
    }
    probeRoles.push(PROBE, NOSEQ)
    // sequence SELECT only, for PROBE, on both databases; no table grant of any kind
    for (const db of [A, B]) {
      await adminQuery(ADMIN, db, `GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${q(PROBE)}`)
    }
  }, 60_000)

  it('the premise: the probe role has no SELECT on any table of A, and A has tables', async () => {
    const [r] = await adminQuery<{ tables: number; selectable: number }>(
      ADMIN,
      A,
      `SELECT count(*)::int AS tables,
              count(*) FILTER (WHERE has_table_privilege($1, c.oid, 'SELECT'))::int AS selectable
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
      [PROBE],
    )
    expect(r!.tables).toBeGreaterThan(0)
    expect(r!.selectable).toBe(0)
  })

  it('without the switch the same role is refused: a full run would have to read rows, and it cannot', async () => {
    let message = ''
    try {
      await compareDatabases(probeUrl(A), probeUrl(B))
    } catch (err) {
      message = (err as Error).message
    }
    // Either refusal is a table-row read that the role cannot do: "permission denied for table" (no SELECT) or, where a
    // table has a row policy, row_security = off's "query would be affected by row-level security policy".
    expect(message).toMatch(/permission denied for table|row-level security policy/)
  })

  it('catalog-only as the probe: the catalogs are the same, seed-rows is skipped, and no row is read', async () => {
    const c = await compareDatabases(probeUrl(A), probeUrl(B), { catalogOnly: true })
    expect(c.report.problems).toEqual([])
    expect(c.report.ok).toBe(true)
    expect(c.report.skipped).toEqual(['seed-rows'])
    expect(c.report.sections.find((s) => s.section === 'seed-rows')!.skipped).toBe(true)
    expect(c.notesA.catalogOnly).toBe(true)
    expect(c.notesA.seedTables).toBe(0)
    expect(c.notesA.seedRows).toBe(0)
    expect(c.notesB.seedRows).toBe(0)
    expect(c.readOnlyA).toBe('on')
    expect(c.readOnlyB).toBe('on')
  })

  it('catalog-only with no SELECT on the sequences is REFUSED (a loud error), not a silent skip of the positions', async () => {
    let message = ''
    try {
      await compareDatabases(probeUrl(A, NOSEQ), probeUrl(B, NOSEQ), { catalogOnly: true })
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toMatch(/permission denied for sequence/)
  })

  it('catalog-only still catches a catalog difference: a policy removed from a copy of B is red', async () => {
    const b = await copyOfB('ctl-co-policy')
    const [pol] = await adminQuery<{ t: string; p: string }>(
      ADMIN,
      b,
      `SELECT tablename AS t, policyname AS p FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2 LIMIT 1`,
    )
    await runOn(b, `DROP POLICY ${q(pol!.p)} ON ${q(pol!.t)}`)
    const c = await compareDatabases(probeUrl(A), probeUrl(b), { catalogOnly: true })
    expect(c.report.ok).toBe(false)
    expect(onlyA(c.report, 'policies')).toEqual([`policy public.${pol!.t}.${pol!.p}`])
  })

  it('the command line, catalog-only as the probe: exit 3, not a full match, no raw password, no URL', () => {
    const script = fileURLToPath(new URL('../pg-catalog-compare.ts', import.meta.url))
    const r = spawnSync('npx', ['tsx', script, '--catalog-only'], {
      env: { ...process.env, CATALOG_COMPARE_A_URL: probeUrl(A), CATALOG_COMPARE_B_URL: probeUrl(B), CATALOG_COMPARE_RENAMES: EMPTY_MAP },
      encoding: 'utf-8',
      timeout: 120_000,
    })
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(3)
    expect(r.stdout).toContain('RESULT: CATALOG OK, ROWS NOT COMPARED (not a full match)')
    expect(r.stdout).not.toContain('RESULT: OK')
    expect(r.stdout).toMatch(/seed-rows\s+SKIPPED/)
    expect(out).not.toContain(PROBE_PW)
    expect(out).not.toContain(`:${PROBE_PW}@`)
    expect(out).not.toContain(probeUrl(A))
  }, 120_000)

  it('a failing connection with the RIGHT raw password: the password, bare or in URL form, is in no message', async () => {
    // the password is correct; the database name is not, so the connection fails after the URL was built
    const missing = new URL(probeUrl(A))
    missing.pathname = `/catcmp_no_such_db_${process.pid}`
    const missingUrl = missing.toString()
    let message = ''
    try {
      await compareDatabases(missingUrl, probeUrl(B), { catalogOnly: true })
    } catch (err) {
      message = (err as Error).message
    }
    expect(message.length).toBeGreaterThan(0)
    expect(message).not.toContain(PROBE_PW)
    expect(message).not.toContain(missingUrl)
    expect(message).not.toContain(`:${PROBE_PW}@`)
  })

  it('the command line on that failure: exit 2, and neither the raw password nor the URL is printed', () => {
    const missing = new URL(probeUrl(A))
    missing.pathname = `/catcmp_no_such_db_${process.pid}`
    const missingUrl = missing.toString()
    const script = fileURLToPath(new URL('../pg-catalog-compare.ts', import.meta.url))
    const r = spawnSync('npx', ['tsx', script, '--catalog-only'], {
      env: { ...process.env, CATALOG_COMPARE_A_URL: missingUrl, CATALOG_COMPARE_B_URL: probeUrl(B) },
      encoding: 'utf-8',
      timeout: 120_000,
    })
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out).toBe(2)
    expect(out).not.toContain(PROBE_PW)
    expect(out).not.toContain(missingUrl)
  }, 120_000)
})
