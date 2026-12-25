// src/db/dialect.ts on a real PostgreSQL server (MARVEEN_PG_TEST_URL, `npm run test:pg`), checked against oracles that are
// not PostgreSQL: JS Intl for the local days, a byte comparison for the order, and a table of expected results for the
// case-insensitive matches. The shape of the fragments without a server: src/__tests__/dialect.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { checkZoneName, epochLocalDate, epochLocalMonth, eqNoCase, groupConcatDistinct, likeNoCase, localTimeZone, orderBytes, orderNoCase } from '../../db/dialect.js'
import { likeContains, likePrefix } from '../../db/like.js'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'

let pgdb: PgTestDb
const ORIGINAL_TZ = process.env.TZ

beforeAll(async () => {
  pgdb = await createPgTestDb()
  await pgdb.pool.query('CREATE TABLE ord_t (id bigint PRIMARY KEY, name text)')
}, 60000)

afterAll(async () => {
  await pgdb?.close()
})

afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

/** Runs `sql` on PostgreSQL and returns the rows as plain arrays of column values. */
async function pgRows(sql: string): Promise<unknown[][]> {
  const p = await pgdb.pool.query({ text: sql, rowMode: 'array' })
  return p.rows as unknown[][]
}

const sqlText = (v: string | null): string => (v === null ? 'NULL' : `'${v.replace(/'/g, "''")}'`)

/** Local day/month labels of `epochs` on PostgreSQL, in the order given. */
async function labels(epochs: (number | null)[], fn: typeof epochLocalDate): Promise<unknown[]> {
  const rows = epochs.map((e, i) => `SELECT ${i} AS i, ${e === null ? 'NULL' : e} AS v`).join(' UNION ALL ')
  const r = await pgRows(`SELECT ${fn('v')} AS label FROM (${rows}) ORDER BY i`)
  return r.map((x) => x[0])
}

const utc = (iso: string): number => Date.parse(iso) / 1000

/** The independent oracle: what a person in `zone` would read off the wall clock. */
function oracle(zone: string, epoch: number, part: 'day' | 'month'): string {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const day = f.format(new Date(epoch * 1000))
  return part === 'day' ? day : day.slice(0, 7)
}

const EDGES: number[] = [
  utc('2026-03-29T00:59:59Z'), utc('2026-03-29T01:00:00Z'),   // Europe: the clocks go forward at 01:00 UTC
  utc('2026-10-25T00:59:59Z'), utc('2026-10-25T01:00:00Z'),   // Europe: the clocks go back at 01:00 UTC (the 02:xx hour happens twice)
  utc('2026-03-28T22:59:59Z'), utc('2026-03-28T23:00:00Z'),   // Budapest midnight
  utc('2026-03-08T06:59:59Z'), utc('2026-03-08T07:00:00Z'),   // New York: forward
  utc('2026-11-01T05:59:59Z'), utc('2026-11-01T06:00:00Z'),   // New York: back
  utc('2026-10-31T23:30:00Z'),                                // the month edge: October in UTC, November in Budapest
  utc('2026-12-31T23:30:00Z'),                                // the year edge
  utc('2026-06-30T22:30:00Z'),                                // summer: July locally, June in UTC
  utc('1970-01-01T00:00:00Z'), utc('2038-01-19T03:14:08Z'),   // zero and past 2^31
  1774745999.5,                                               // fractional seconds
  // Second-exact month and year starts of each zone: the second before and the second of local midnight. A label that is
  // off by one second (x + 1, x - 1) is right everywhere else and wrong exactly on these pairs.
  utc('2026-10-31T22:59:59Z'), utc('2026-10-31T23:00:00Z'),   // Budapest: 2026-11-01 00:00 CET
  utc('2026-11-01T03:59:59Z'), utc('2026-11-01T04:00:00Z'),   // New York: 2026-11-01 00:00 EDT
  utc('2026-10-31T23:59:59Z'), utc('2026-11-01T00:00:00Z'),   // UTC
  utc('2026-12-31T22:59:59Z'), utc('2026-12-31T23:00:00Z'),   // Budapest: 2027-01-01 00:00 CET
  utc('2027-01-01T04:59:59Z'), utc('2027-01-01T05:00:00Z'),   // New York: 2027-01-01 00:00 EST
  utc('2026-12-31T23:59:59Z'), utc('2027-01-01T00:00:00Z'),   // UTC
  utc('2026-06-30T21:59:59Z'), utc('2026-06-30T22:00:00Z'),   // Budapest: 2026-07-01 00:00 CEST
  utc('2026-07-01T03:59:59Z'), utc('2026-07-01T04:00:00Z'),   // New York: 2026-07-01 00:00 EDT
]

describe.each(['Europe/Budapest', 'America/New_York', 'UTC'])('local day and month, process zone %s', (zone) => {
  it('the labels are the local day and month the wall clock shows, NULL stays NULL', async () => {
    process.env.TZ = zone
    expect(localTimeZone()).toBe(zone)
    expect(await labels([...EDGES, null], epochLocalDate)).toEqual([...EDGES.map((e) => oracle(zone, e, 'day')), null])
    expect(await labels([...EDGES, null], epochLocalMonth)).toEqual([...EDGES.map((e) => oracle(zone, e, 'month')), null])
  })

  it('PostgreSQL knows the zone name the fragment puts in the SQL text', async () => {
    process.env.TZ = zone
    const r = await pgdb.pool.query('SELECT 1 FROM pg_timezone_names WHERE name = $1', [checkZoneName(localTimeZone())])
    expect(r.rowCount, `PostgreSQL has no zone ${zone}: the day labels would be wrong, not loud`).toBe(1)
  })
})

describe('a DST day is 23 or 25 hours long on PostgreSQL', () => {
  it('Europe/Budapest: 23 hourly instants on 2026-03-29, 25 on 2026-10-25, 24 on a normal day', async () => {
    process.env.TZ = 'Europe/Budapest'
    const start = utc('2026-03-27T00:00:00Z')
    // one instant per hour to the end of October, generated inside PostgreSQL by a recursive CTE
    const r = await pgRows(`
      WITH RECURSIVE h(i, v) AS (
        SELECT CAST(0 AS BIGINT), CAST(${start} AS BIGINT)
        UNION ALL SELECT i + 1, v + 3600 FROM h WHERE i < ${24 * 215})
      SELECT ${epochLocalDate('v')} AS day, count(*) AS n FROM h GROUP BY 1 ORDER BY 1`)
    const m: Record<string, number> = Object.fromEntries(r.map((x) => [String(x[0]), Number(x[1])]))
    expect(m['2026-03-29']).toBe(23)
    expect(m['2026-10-25']).toBe(25)
    expect(m['2026-06-15']).toBe(24)
  })
})

describe('eqNoCase', () => {
  const PAIRS: [string | null, string | null, 0 | 1 | null][] = [
    ['A', 'a', 1], ['a_b', 'A_B', 1], ['', '', 1], ['abc', 'abd', 0],
    ['Ő', 'ő', 0],                  // O-double-acute vs o-double-acute: the fold is ASCII only, so not equal
    ['É', 'é', 0],                  // E-acute vs e-acute: not equal
    ['straße', 'STRASSE', 0],
    [null, 'a', null], ['a', null, null], [null, null, null], ['', null, null],
  ]

  it('matches the table: the fold is ASCII only, NULL is unknown', async () => {
    const rows = PAIRS.map(([a, b], i) => `SELECT ${i} AS i, ${sqlText(a)} AS a, ${sqlText(b)} AS b`).join(' UNION ALL ')
    const r = await pgRows(`SELECT ${eqNoCase('a', 'b')} AS r FROM (${rows}) ORDER BY i`)
    const norm = (v: unknown): 0 | 1 | null => (v === null ? null : v === true || v === 1 ? 1 : 0)
    expect(r.map((x) => norm(x[0]))).toEqual(PAIRS.map((p) => p[2]))
  })

  it('works against a column and a bound parameter too', async () => {
    await pgdb.pool.query('CREATE TABLE eq_t (id bigint PRIMARY KEY, u text)')
    const names = ['Alice', 'alice2', 'Őra', 'Bob']
    for (const [i, n] of names.entries()) {
      await pgdb.pool.query('INSERT INTO eq_t VALUES ($1, $2)', [i, n])
    }
    const p = await pgdb.pool.query(`SELECT id FROM eq_t WHERE ${eqNoCase('u', '$1')} ORDER BY id`, ['ALICE'])
    expect(p.rows).toEqual([{ id: 0 }])
    const p2 = await pgdb.pool.query(`SELECT id FROM eq_t WHERE ${eqNoCase('u', '$1')}`, ['őRA'])   // o-double-acute: no match
    expect(p2.rows).toEqual([])
  })
})

describe('likeNoCase', () => {
  const LONG = `${'x'.repeat(5000)}Needle${'y'.repeat(5000)}`
  // [value, pattern as written to LIKE, expected]. Patterns built by likeContains / likePrefix are the real call shape.
  const CASES: [string | null, string | null, 0 | 1 | null][] = [
    // ASCII case: equal in every combination of upper / lower on the two sides (a one-sided fold goes red here)
    ['a', 'A', 1], ['A', 'a', 1], ['ALICE', 'ALICE', 1], ['alice', 'alice', 1], ['Alice', 'aLICE', 1],
    ['Alice', likeContains('ALI'), 1], ['ALICE', likePrefix('ali'), 1], ['alice', likePrefix('ALI'), 1], ['Bob', likePrefix('ali'), 0],
    // non-ASCII is NOT folded: O-double-acute vs o-double-acute, E-acute, sharp s
    ['Őra', 'őra', 0], ['őra', 'ŐRA', 0], ['Őra', likeContains('ő'), 0], ['Őra', likeContains('Ő'), 1], ['É', 'é', 0], ['straße', 'STRASSE', 0],
    ['Őra', 'őRA%', 0], ['ŐRA', 'Őra', 1],
    // wildcards unescaped stay wildcards
    ['abc', 'a_c', 1], ['abc', 'A%', 1], ['abc', 'a_', 0], ['ABC', '_b_', 1],
    // wildcards and the backslash escaped by likeContains / likePrefix are literals
    ['a%b', likeContains('%'), 1], ['ab', likeContains('%'), 0], ['a_b', likeContains('_'), 1], ['ab', likeContains('_'), 0],
    ['a\\b', likeContains('\\'), 1], ['ab', likeContains('\\'), 0], ['A_B', likePrefix('a_'), 1], ['AXB', likePrefix('a_'), 0],
    ['100%', likeContains('0%'), 1], ['1000', likeContains('0%'), 0],
    // NULL is unknown
    [null, '%', null], ['a', null, null], [null, null, null],
    // empty string
    ['', '', 1], ['', '%', 1], ['a', '', 0], ['', likeContains(''), 1], ['', likePrefix('a'), 0],
    // long value
    [LONG, likeContains('nEEDLE'), 1], [LONG, likeContains('needlez'), 0], [LONG, likePrefix('XXX'), 1],
  ]

  it('matches the table, case-insensitively for ASCII only', async () => {
    const rows = CASES_SQL(CASES)
    const r = await pgRows(`SELECT i, ${likeNoCase('v', 'p')} AS r FROM (${rows}) ORDER BY i`)
    const norm = (v: unknown): 0 | 1 | null => (v === null ? null : v === true || v === 1 ? 1 : 0)
    expect(r.map((x) => norm(x[1]))).toEqual(CASES.map((c) => c[2]))
  })

  it('works against a column and a bound parameter, upper and lower case', async () => {
    await pgdb.pool.query('CREATE TABLE like_t (id bigint PRIMARY KEY, name text)')
    const names = ['Alice', 'alicia', 'Őra', 'Bob_x', 'BobXx', null]
    for (const [i, n] of names.entries()) {
      await pgdb.pool.query('INSERT INTO like_t VALUES ($1, $2)', [i, n])
    }
    for (const [text, ids] of [['ALI', [0, 1]], ['ali', [0, 1]], ['ő', []], ['Ő', [2]], ['bob_', [3]], ['%', []]] as [string, number[]][]) {
      const p = await pgdb.pool.query(`SELECT id FROM like_t WHERE ${likeNoCase('name', '$1')} ORDER BY id`, [likeContains(text)])
      expect(p.rows.map((x) => Number(x.id)), text).toEqual(ids)
    }
  })
})

/** `SELECT i, v, p` rows (UNION ALL of literals) for the likeNoCase table. */
function CASES_SQL(cases: [string | null, string | null, 0 | 1 | null][]): string {
  return cases.map(([v, p], i) => `SELECT ${i} AS i, ${sqlText(v)} AS v, ${sqlText(p)} AS p`).join(' UNION ALL ')
}

describe('orderNoCase and orderBytes', () => {
  const NAMES = ['a_b', 'a-b', 'Ab', 'ab', 'AB', 'aB', 'Ő', 'ő', '_x', ' sp', 'a1', 'Z', 'é', 'B', 'b', 'ab ', 'a', 'ÿ', '10', '9']

  /** The oracle: bytes of the ASCII-folded name, then the raw bytes (the tie-break), then the id. */
  function expected(): number[] {
    const fold = (s: string): Buffer => Buffer.from(s.replace(/[A-Z]/g, (c) => c.toLowerCase()), 'utf8')
    return NAMES.map((n, id) => ({ n, id }))
      .sort((x, y) => Buffer.compare(fold(x.n), fold(y.n)) || Buffer.compare(Buffer.from(x.n), Buffer.from(y.n)) || x.id - y.id)
      .map((x) => x.id)
  }

  it('the server default collation really differs from byte order on this data (else the cell proves nothing)', async () => {
    await pgdb.pool.query('TRUNCATE ord_t')
    for (const [id, n] of NAMES.entries()) await pgdb.pool.query('INSERT INTO ord_t VALUES ($1, $2)', [id, n])
    const dflt = await pgdb.pool.query('SELECT id FROM ord_t ORDER BY name, id')
    const bytes = await pgdb.pool.query('SELECT id FROM ord_t ORDER BY name COLLATE "C", id')
    expect(dflt.rows.map((r) => Number(r.id)), 'the database collation is C: this cell cannot tell a missing COLLATE "C"').not.toEqual(
      bytes.rows.map((r) => Number(r.id)))
  })

  it('the order is the byte order of the folded name, with a byte tie-break', async () => {
    await pgdb.pool.query('TRUNCATE ord_t')
    for (const [id, n] of NAMES.entries()) {
      await pgdb.pool.query('INSERT INTO ord_t VALUES ($1, $2)', [id, n])
    }
    const r = await pgRows(`SELECT id FROM ord_t ORDER BY ${orderNoCase('name')}, ${orderBytes('name')}, id`)
    expect(r.map((x) => Number(x[0]))).toEqual(expected())
  })

  it('names that tie after the fold (Ab, ab, AB, aB) come out in byte order of the raw name', async () => {
    const r = await pgRows(
      `SELECT name FROM ord_t WHERE ${eqNoCase('name', "'ab'")} ORDER BY ${orderNoCase('name')}, ${orderBytes('name')}, id`)
    expect(r.map((x) => x[0])).toEqual(['AB', 'Ab', 'aB', 'ab'])
  })

  it('NULL sorts LAST for ASC by default on PostgreSQL; NULLS FIRST and NULLS LAST make it explicit', async () => {
    await pgdb.pool.query('CREATE TABLE ord_n (id bigint PRIMARY KEY, name text)')
    const rows: [number, string | null][] = [[1, 'b'], [2, null], [3, 'A'], [4, null], [5, 'a']]
    for (const [id, n] of rows) {
      await pgdb.pool.query('INSERT INTO ord_n VALUES ($1, $2)', [id, n])
    }
    const q = (nulls: string): string =>
      `SELECT id FROM ord_n ORDER BY ${orderNoCase('name')} ${nulls}, ${orderBytes('name')} ${nulls}, id`
    const ids = (r: unknown[][]): number[] => r.map((x) => Number(x[0]))
    // Folded: 'a' (id 3, byte order puts 'A' first), 'a' (id 5), 'b' (id 1), then the two NULLs by id.
    expect(ids(await pgRows(q('')))).toEqual([3, 5, 1, 2, 4])
    expect(ids(await pgRows(q('NULLS FIRST')))).toEqual([2, 4, 3, 5, 1])
    expect(ids(await pgRows(q('NULLS LAST')))).toEqual([3, 5, 1, 2, 4])
  })
})

describe('groupConcatDistinct', () => {
  // (group, text value, integer value); NULL in the text column is skipped, a group of NULLs aggregates to NULL
  const ROWS: [number, string | null, number | null][] = [
    [1, 'b', 3], [1, 'a', 1], [1, 'b', 3], [1, null, null], [1, 'c', 2],   // duplicates collapse, NULL is skipped
    [2, null, null], [2, null, null],                                       // only NULLs: NULL
    [3, '', 7],                                                             // an empty string is a value
    [4, 'x,y', 4],                                                          // a comma in a value is not escaped
    [5, 'only', 5],
  ]

  /** Per group: the distinct values as a sorted list (the order is not portable), or null for a NULL aggregate. */
  async function groups(col: string): Promise<Record<number, string[] | null>> {
    await pgdb.pool.query('CREATE TABLE IF NOT EXISTS agg_t (g bigint, s text, n bigint)')
    await pgdb.pool.query('TRUNCATE agg_t')
    for (const r of ROWS) {
      await pgdb.pool.query('INSERT INTO agg_t VALUES ($1, $2, $3)', r)
    }
    const rows = await pgRows(`SELECT g, ${groupConcatDistinct(col)} AS v FROM agg_t GROUP BY g ORDER BY g`)
    return Object.fromEntries(rows.map((x) => [Number(x[0]), x[1] === null ? null : String(x[1]).split(',').sort()]))
  }

  it('text column: the distinct values per group (sorted, the order is not portable)', async () => {
    const want = { 1: ['a', 'b', 'c'], 2: null, 3: [''], 4: ['x', 'y'], 5: ['only'] }
    expect(await groups('s')).toEqual(want)
  })

  it('integer column: decimal text, duplicates collapsed', async () => {
    const want = { 1: ['1', '2', '3'], 2: null, 3: ['7'], 4: ['4'], 5: ['5'] }
    expect(await groups('n')).toEqual(want)
  })

  it('the separator is a bare comma (no space)', async () => {
    await groups('s')   // loads the fixture rows this cell reads
    const r = await pgRows(`SELECT ${groupConcatDistinct('s')} AS v FROM agg_t WHERE g = 1`)
    expect(String(r[0]![0])).toBe('a,b,c')
  })
})
