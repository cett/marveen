// The seed rows and the unixepoch() function of the PostgreSQL baseline (src/migrations-pg/0001_baseline.sql).
//
// The seed block inserts rows into six tables. The row counts it must produce are pinned below (SEED_COUNTS); the block's text
// is pinned by the migration pins (migrations-pg-pins.test.ts). The comparison with the SQLite chain was removed with that chain.
// The mutants of the unixepoch() function are here too: each changes the function or one of its uses in a scratch copy of the
// baseline, and the check has to report it. Every behaviour case runs in a rolled-back transaction.
//
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createPgTestDb, dropPgTemplate, type PgTestDb } from '../helpers/pg-test-db.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const PG_MIGRATIONS = path.join(ROOT, 'src', 'migrations-pg')
const BASELINE_FILE = path.join(PG_MIGRATIONS, '0001_baseline.sql')
const BEGIN_MARK = '-- BEGIN GENERATED SEED'
const END_MARK = '-- END GENERATED SEED'
/** Row counts of the seed on a fresh database (the six seeded tables). A change to the seed block must change these on purpose. */
const SEED_COUNTS = { autonomy_categories: 15, egress_allowlist: 204, model_profile_map: 4, otel_metrics_export_state: 1, system_config: 1, tenants: 1 }

/** What the unixepoch() function has to be, as a list of broken promises (empty = fine). The caller provides the transaction. */
async function unixepochProblems(c: pg.ClientBase): Promise<string[]> {
  const out: string[] = []
  const meta = (await c.query(
    `SELECT p.provolatile AS vol, p.pronargs AS nargs, pg_get_function_result(p.oid) AS ret, l.lanname AS lang
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
      WHERE p.proname = 'unixepoch' AND p.pronamespace = current_schema()::regnamespace`,
  )).rows
  if (meta.length !== 1) return [`expected exactly one unixepoch() in the schema, found ${meta.length}`]
  const m = meta[0]
  if (m.nargs !== 0) out.push(`takes ${m.nargs} argument(s)`)
  if (m.ret !== 'bigint') out.push(`returns ${m.ret}, not bigint`)
  if (m.vol !== 's') out.push(`volatility is ${m.vol}, not STABLE (s)`)
  if (m.lang !== 'sql') out.push(`language is ${m.lang}, not sql`)
  // STABLE like now(): the value does not move inside one transaction, like SQLite's inside one statement
  const first = (await c.query('SELECT unixepoch()::text AS u')).rows[0].u
  await c.query('SELECT pg_sleep(1.1)')
  const second = (await c.query('SELECT unixepoch()::text AS u, floor(extract(epoch from now()))::bigint::text AS n')).rows[0]
  if (first !== second.u) out.push(`moved inside a transaction: ${first} then ${second.u}`)
  if (second.u !== second.n) out.push(`${second.u} is not floor(extract(epoch from now()))::bigint = ${second.n}`)
  return out
}

/** The one spelling of the clock every default, trigger and the function use: SQLite's unixepoch() truncates, a bare ::bigint cast rounds. */
const FLOORED_NOW = 'floor(extract(epoch from now()))::bigint'

/**
 * Lines of a baseline text that read the epoch without the floor (empty = fine). A bare `extract(epoch from now())::bigint`
 * rounds half up, so from the second's half onward it is one second ahead of SQLite's unixepoch().
 */
function unflooredEpochLines(text: string): number[] {
  const bad: number[] = []
  text.split('\n').forEach((line, i) => {
    const total = (line.match(/extract\s*\(\s*epoch/gi) ?? []).length
    const floored = line.split(FLOORED_NOW).length - 1
    if (total !== floored) bad.push(i + 1)
  })
  return bad
}

/**
 * The rounding itself, on a live database (empty = fine). now() is fixed inside a transaction, so the second's fraction only
 * moves BETWEEN transactions: this starts short transactions until one begins in the upper half of a second (the half where a
 * rounding cast and a floor disagree; at most about 1 s of looping, capped at 2 s) and checks unixepoch() and a column default
 * there. Not finding such a transaction is itself a problem: a check that never reached the upper half would pass vacuously.
 */
async function floorProblems(c: pg.ClientBase): Promise<string[]> {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    await c.query('BEGIN')
    try {
      const t = (await c.query(
        `SELECT (extract(epoch from now()) % 1)::float8 AS frac, ${FLOORED_NOW}::text AS fl, unixepoch()::text AS u`,
      )).rows[0]
      if (t.frac > 0.5) {
        const out: string[] = []
        if (t.u !== t.fl) out.push(`unixepoch() is ${t.u}, the floor is ${t.fl} (fraction ${t.frac.toFixed(3)})`)
        const d = (await c.query(`INSERT INTO tenants (id, display_name) VALUES ('tenant-floor', 'Floor') RETURNING created_at::text AS d`)).rows[0].d
        if (d !== t.fl) out.push(`a column default is ${d}, the floor is ${t.fl} (fraction ${t.frac.toFixed(3)})`)
        return out
      }
    } finally {
      await c.query('ROLLBACK')
    }
    await new Promise((r) => setTimeout(r, 20))
  }
  return ['no transaction began in the upper half of a second within 2 s: the floor was not exercised']
}

let db: PgTestDb
let probe: pg.Client
let baselineText: string

beforeAll(async () => {
  baselineText = readFileSync(BASELINE_FILE, 'utf8')
  db = await createPgTestDb()
  probe = new pg.Client({ connectionString: db.url })
  await probe.connect()
})

afterAll(async () => {
  await probe?.end()
  await db?.close()
})

/** Runs `fn` inside a transaction that is rolled back whatever happens. */
async function rolledBack<T>(c: pg.ClientBase, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN')
  try {
    return await fn()
  } finally {
    await c.query('ROLLBACK')
  }
}

// ── behaviour the seed has to have ──────────────────────────────────────────

describe('seed behaviour', () => {
  const block = (): string => baselineText.slice(baselineText.indexOf(BEGIN_MARK), baselineText.indexOf(END_MARK))

  it('the block can run again: it neither fails nor duplicates, and it does not overwrite a row someone changed', async () => {
    await rolledBack(probe, async () => {
      await probe.query(`UPDATE tenants SET display_name = 'renamed' WHERE id = 'default'`)
      await probe.query(`DELETE FROM egress_allowlist WHERE id = (SELECT min(id) FROM egress_allowlist)`)
      await probe.query(block())
      await probe.query(block())
      const r = await probe.query(`SELECT display_name FROM tenants WHERE id = 'default'`)
      expect(r.rows[0].display_name).toBe('renamed')
      // the deleted allowlist row came back once, and nothing else was duplicated
      const counts = await probe.query(`SELECT (SELECT count(*) FROM autonomy_categories)::int AS autonomy_categories,
        (SELECT count(*) FROM egress_allowlist)::int AS egress_allowlist, (SELECT count(*) FROM model_profile_map)::int AS model_profile_map,
        (SELECT count(*) FROM otel_metrics_export_state)::int AS otel_metrics_export_state, (SELECT count(*) FROM system_config)::int AS system_config,
        (SELECT count(*) FROM tenants)::int AS tenants`)
      expect(counts.rows[0]).toEqual(SEED_COUNTS)
    })
  })

  it('the egress allowlist identity is past the seeded rows: a new row does not collide with a seeded id', async () => {
    await rolledBack(probe, async () => {
      const r = await probe.query(`INSERT INTO egress_allowlist (value, type) VALUES ('example.invalid', 'domain') RETURNING id::int AS id`)
      expect(r.rows[0].id).toBeGreaterThan(SEED_COUNTS.egress_allowlist)
      const n = await probe.query(`SELECT count(DISTINCT id)::int AS d, count(*)::int AS n FROM egress_allowlist`)
      expect(n.rows[0].d).toBe(n.rows[0].n)
    })
  })

  it('the migration-run timestamp columns are filled by the server default, not NULL', async () => {
    const r = await probe.query(`
      SELECT (SELECT count(*) FROM tenants WHERE created_at IS NULL)::int AS a,
             (SELECT count(*) FROM egress_allowlist WHERE added_at IS NULL)::int AS b,
             (SELECT count(*) FROM autonomy_categories WHERE updated_at IS NULL)::int AS c,
             (SELECT count(*) FROM model_profile_map WHERE updated_at IS NULL)::int AS d,
             (SELECT count(*) FROM system_config WHERE updated_at IS NULL)::int AS e`)
    expect(r.rows[0]).toEqual({ a: 0, b: 0, c: 0, d: 0, e: 0 })
  })
})

describe('mutants (baseline file): a baseline text that loses or alters a seed row fails on a database built from it', () => {
  let dir: string | null = null
  let built: PgTestDb | null = null
  let builtProbe: pg.Client | null = null

  async function buildFrom(mutated: string): Promise<pg.Client> {
    dir = mkdtempSync(path.join(tmpdir(), 'marveen-seed-mutant-'))
    for (const f of ['0001_baseline.sql']) copyFileSync(path.join(PG_MIGRATIONS, f), path.join(dir, f))
    writeFileSync(path.join(dir, '0001_baseline.sql'), mutated)
    built = await createPgTestDb({ migrationsDir: dir })
    builtProbe = new pg.Client({ connectionString: built.url })
    await builtProbe.connect()
    return builtProbe
  }

  /** Ends the mutant's connection, drops its database and its template, removes the scratch directory. Safe to call twice. */
  async function tearDown(): Promise<void> {
    const [b, p, d] = [built, builtProbe, dir]
    built = null; builtProbe = null; dir = null
    await p?.end().catch(() => undefined)
    await b?.close().catch(() => undefined)
    if (b) await dropPgTemplate(b.template).catch(() => undefined)
    if (d) rmSync(d, { recursive: true, force: true })
  }

  afterAll(tearDown)

  it('the unixepoch() function removed from the baseline text is reported', async () => {
    // the function and its owner statement (pg_dump writes the owner as a separate ALTER; the chain did not)
    const withoutFn = baselineText
      .replace(/CREATE FUNCTION (?:public\.)?unixepoch\(\)[\s\S]*?\$\$;\n/, '')
      .replace(/ALTER FUNCTION (?:public\.)?unixepoch\(\) OWNER TO [^;]+;\n/, '')
    const c = await buildFrom(withoutFn)
    try {
      // pg_dump writes the function with its schema (public.unixepoch); the chain wrote it bare. Both are the same function.
      expect(baselineText).toMatch(/CREATE FUNCTION (?:public\.)?unixepoch\(\)/)
      expect(await rolledBack(c, () => unixepochProblems(c))).toEqual(['expected exactly one unixepoch() in the schema, found 0'])
    } finally {
      await tearDown()
    }
  })

  it('mutant: unixepoch() back on the rounding cast is reported by the behaviour cell and the text cell', async () => {
    // a replacer function: in a replacement STRING `$$` would collapse to one `$` and break the dollar quote
    const mutated = baselineText.replace(`SELECT ${FLOORED_NOW}\n$$;`, () => 'SELECT extract(epoch from now())::bigint\n$$;')
    expect(mutated).not.toBe(baselineText)
    expect(unflooredEpochLines(mutated)).toHaveLength(1)
    const c = await buildFrom(mutated)
    try {
      const problems = await floorProblems(c)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toMatch(/^unixepoch\(\) is \d+, the floor is \d+ \(fraction 0\.[5-9]/)
    } finally {
      await tearDown()
    }
  })

  it('mutant: a column default back on the rounding cast is reported by the behaviour cell and the text cell', async () => {
    // the tenants table of the baseline (pg_dump layout): `created_at bigint DEFAULT <expr> NOT NULL,` then `disabled_at bigint,`
    const mutated = baselineText.replace(
      `created_at bigint DEFAULT ${FLOORED_NOW} NOT NULL,\n    disabled_at bigint,`,
      'created_at bigint DEFAULT extract(epoch from now())::bigint NOT NULL,\n    disabled_at bigint,',
    )
    expect(mutated).not.toBe(baselineText)
    expect(unflooredEpochLines(mutated)).toHaveLength(1)
    const c = await buildFrom(mutated)
    try {
      const problems = await floorProblems(c)
      expect(problems).toHaveLength(1)
      expect(problems[0]).toMatch(/^a column default is \d+, the floor is \d+ \(fraction 0\.[5-9]/)
    } finally {
      await tearDown()
    }
  })

  it('mutant: a trigger assignment back on the rounding cast is reported by the text cell', () => {
    const mutated = baselineText.replace(`NEW.updated_at := ${FLOORED_NOW};`, 'NEW.updated_at := extract(epoch from now())::bigint;')
    expect(mutated).not.toBe(baselineText)
    expect(unflooredEpochLines(mutated)).toHaveLength(1)
  })
})

// ── unixepoch() ─────────────────────────────────────────────────────────────

describe('unixepoch()', () => {
  it('is one zero-argument SQL function returning bigint, STABLE, equal to the epoch of now() and fixed inside a transaction', async () => {
    await rolledBack(probe, async () => expect(await unixepochProblems(probe)).toEqual([]))
  })

  it('is close to the wall clock', async () => {
    const r = await probe.query('SELECT unixepoch()::text AS u')
    expect(Math.abs(Number(r.rows[0].u) - Date.now() / 1000)).toBeLessThan(5)
  })

  it('runs in the shapes the module SQL uses: as a value, in arithmetic, as an explicit column value', async () => {
    await rolledBack(probe, async () => {
      expect((await probe.query('SELECT (unixepoch() - 3600 < unixepoch()) AS ok')).rows[0].ok).toBe(true)
      await probe.query(`INSERT INTO tenants (id, display_name, created_at) VALUES ('tenant-a', 'Tenant A', unixepoch())`)
      const r = await probe.query(`SELECT (created_at = unixepoch()) AS ok FROM tenants WHERE id = 'tenant-a'`)
      expect(r.rows[0].ok).toBe(true)
    })
  })

  it('mutant: a VOLATILE clock-based unixepoch() is reported', async () => {
    await rolledBack(probe, async () => {
      await probe.query(`CREATE OR REPLACE FUNCTION unixepoch() RETURNS bigint LANGUAGE sql VOLATILE AS $$ SELECT extract(epoch from clock_timestamp())::bigint $$`)
      const problems = await unixepochProblems(probe)
      expect(problems.some((p) => /volatility is v/.test(p))).toBe(true)
      expect(problems.some((p) => /moved inside a transaction|not floor/.test(p))).toBe(true)
    })
  })

  it('truncates like SQLite: in the upper half of a second it is the floor, not the rounded-up next second', async () => {
    expect(await floorProblems(probe)).toEqual([])
  })

  it('the baseline text reads the epoch only as floor(extract(epoch from now()))::bigint, in every default, trigger and the function', () => {
    expect(unflooredEpochLines(baselineText)).toEqual([])
    // not vacuous: the text really has the floored spelling in many places (defaults, triggers, the function)
    expect(baselineText.split(FLOORED_NOW).length - 1).toBeGreaterThan(40)
    expect(baselineText).toMatch(/CREATE FUNCTION (?:public\.)?unixepoch\(\)[^$]*\$\$\s*SELECT floor\(extract\(epoch from now\(\)\)\)::bigint\s*\$\$;/)
  })

  it('the text check reports every unfloored shape: a default, a trigger assignment, a rounding cast, an integer cast, another clock', () => {
    const lines = [
      `a bigint NOT NULL DEFAULT (${FLOORED_NOW}),`,
      'b bigint NOT NULL DEFAULT (extract(epoch from now())::bigint),',
      `NEW.updated_at := ${FLOORED_NOW};`,
      'NEW.updated_at := extract(epoch from now())::bigint;',
      'SELECT round(extract(epoch from now()))::bigint',
      'SELECT extract(epoch from now())::integer',
      'SELECT extract( epoch from clock_timestamp())::bigint',
      `x := ${FLOORED_NOW} + extract(epoch from now())::bigint;`,
    ].join('\n')
    expect(unflooredEpochLines(lines)).toEqual([2, 4, 5, 6, 7, 8])
  })

  it('mutant: a function that returns the wrong type or the wrong number is reported', async () => {
    await rolledBack(probe, async () => {
      await probe.query('DROP FUNCTION unixepoch()')
      await probe.query(`CREATE FUNCTION unixepoch() RETURNS integer LANGUAGE sql STABLE AS $$ SELECT 0 $$`)
      expect(await unixepochProblems(probe)).toContain('returns integer, not bigint')
    })
    await rolledBack(probe, async () => {
      await probe.query('DROP FUNCTION unixepoch()')
      expect(await unixepochProblems(probe)).toEqual(['expected exactly one unixepoch() in the schema, found 0'])
    })
  })
})
