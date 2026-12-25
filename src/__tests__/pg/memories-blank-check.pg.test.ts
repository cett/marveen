// The memories not-blank CHECK on a database built from the PostgreSQL baseline, against isBlankContent: the code-point sweep.
// The sweep asks PostgreSQL for every code point of the CHECK's expression and compares the answer with src/blank-content.ts.
// Its mutant changes the CHECK's character list in a rolled-back transaction, and the sweep has to report the code point.
// These cells do not depend on the SQLite migration chain.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { createPgTestDb, type PgTestDb } from '../helpers/pg-test-db.js'
import { blankSetDisagreement } from '../helpers/pg-parity.js'

const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`
const ZWSP = String.fromCharCode(0x200b)
const BOM = String.fromCharCode(0xfeff)

let db: PgTestDb
let probe: pg.Client

beforeAll(async () => {
  db = await createPgTestDb()
  probe = new pg.Client({ connectionString: db.url })
  await probe.connect()
}, 60000)

afterAll(async () => {
  if (probe) await probe.end()
  if (db) await db.close()
})

describe('memories not-blank CHECK: the code-point sweep', () => {
  it('the code points the CHECK blanks are exactly the ones isBlankContent blanks', async () => {
    expect(await blankSetDisagreement(probe)).toEqual([])
  })

  it('memories not-blank CHECK: a character list that drifts from isBlankContent fails the code-point sweep', async () => {
    const r = await probe.query(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.memories'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%btrim(content,%'`,
    )
    expect(r.rows).toHaveLength(1)
    const { name, def } = r.rows[0] as { name: string; def: string }
    const set = /btrim\(content, '([^']*)'::text\)/s.exec(def)![1]
    const chars = [...set]
    const without = (ch: string): string => chars.filter((x) => x !== ch).join('')
    const body = (s: string): string => `(btrim(content, '${s.replace(/'/g, "''")}') <> '')`
    const replaceCheck = (s: string): string[] => [
      `ALTER TABLE ${q('memories')} DROP CONSTRAINT ${q(name)}`,
      `ALTER TABLE ${q('memories')} ADD CONSTRAINT ${q(name)} CHECK ${body(s)}`,
    ]
    const cases: { label: string; set: string; differs: number }[] = [
      { label: 'zero width space missing', set: without(ZWSP), differs: 0x200b },
      { label: 'soft hyphen missing', set: without(String.fromCharCode(0x00ad)), differs: 0x00ad },
      { label: 'byte order mark missing', set: without(BOM), differs: 0xfeff },
      { label: 'tab missing', set: without('\t'), differs: 0x09 },
      { label: 'a visible letter added', set: set + 'x', differs: 'x'.charCodeAt(0) },
      { label: 'braille blank added', set: set + String.fromCharCode(0x2800), differs: 0x2800 },
    ]
    for (const m of cases) {
      await probe.query('BEGIN')
      try {
        for (const s of replaceCheck(m.set)) await probe.query(s)
        expect(await blankSetDisagreement(probe), m.label).toEqual([m.differs])
      } finally {
        await probe.query('ROLLBACK')
      }
    }
  })
})
