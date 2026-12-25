// The not-blank rule of the memories content, checked on the PostgreSQL database against src/blank-content.ts. The schema
// shape of the database is the snapshot (src/__tests__/helpers/pg-schema-snapshot.ts); this file holds the one comparison
// that is not a schema line: which code points the CHECK blanks, and whether isBlankContent blanks the same ones.
import type pg from 'pg'
import { blankCodePoints } from '../../blank-content.js'

/**
 * The BMP code points on which the memories not-blank CHECK of the PostgreSQL database and isBlankContent disagree.
 * The CHECK is evaluated by PostgreSQL itself for every code point (its own expression, with the column replaced by chr(cp)),
 * so a character list that drifts from src/blank-content.ts shows up here as the code points that differ.
 */
export async function blankSetDisagreement(c: pg.ClientBase): Promise<number[]> {
  const r = await c.query("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.memories'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%btrim(content,%'")
  if (r.rows.length !== 1) throw new Error(`expected exactly one not-blank CHECK on memories, found ${r.rows.length}`)
  const def = (r.rows[0] as { def: string }).def
  const body = def.replace(/^CHECK /, '')
  const expr = body.replace(/\bcontent\b/g, 'chr(cp)')
  if (expr === body) throw new Error('the not-blank CHECK does not mention content')
  const pgBlank = await c.query(`SELECT cp FROM generate_series(1, 65535) cp WHERE cp NOT BETWEEN 55296 AND 57343 AND NOT ${expr} ORDER BY cp`)
  const pgSet = new Set((pgBlank.rows as { cp: number }[]).map((x) => Number(x.cp)))
  const jsSet = new Set(blankCodePoints())
  const differ: number[] = []
  for (let cp = 1; cp <= 0xffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue
    if (pgSet.has(cp) !== jsSet.has(cp)) differ.push(cp)
  }
  return differ
}
