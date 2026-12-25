// The schema snapshot of the PostgreSQL side: one line per schema fact, read from the catalog of a database, sorted.
//
// This is the whole `public` schema and the `app` helper schema as PostgreSQL itself renders them. It has no input from
// any other schema model and no exception list: a full-text column, a GIN index, a trigger or a not-blank CHECK is a line
// like any other. The committed fixture (src/__tests__/fixtures/pg-schema-snapshot.pg16.txt) is the expected set; the
// test compares the live set with it in both directions (diffSnapshot).
//
// Facets, one line each:
//   extension   name and schema (not the version: the fixture does not pin the installed build)
//   relation    name, relkind (r table, p partitioned, v view, m materialized view, f foreign, S sequence), RLS enabled/forced
//   column      name, type, NOT NULL, identity, generation/default expression
//   constraint  table, name, kind (p, u, f, c), definition as PostgreSQL prints it
//   index       name and the full CREATE INDEX text (keys, DESC, predicate, method)
//   trigger     name, table and the full CREATE TRIGGER text (the function it calls is in the function lines)
//   policy      table, name, command, permissive, roles, USING and WITH CHECK expressions
//   grant       one line per relation: the privileges the app role holds on it, or `none`
//   function    schema, name, identity arguments, kind, SECURITY DEFINER, volatility, LEAKPROOF, settings, sha256 of prosrc
//
// Objects that belong to an extension are left out of relation, column, index, trigger and function lines (their owner is
// the extension, not this schema); the extension line itself is kept.
import { createHash } from 'node:crypto'
import type pg from 'pg'

/**
 * One printable line per fact: a multi-line expression must not split a fact over two lines, and a non-ASCII or invisible
 * code point (the not-blank CHECK carries zero-width and soft-hyphen characters) is written as \u{hex}, so the fixture stays
 * readable and an editor cannot silently drop a character from it.
 */
const one = (s: string): string =>
  s.replace(/\s+/g, ' ').trim().replace(/[^\x20-\x7e]/gu, (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`)
/** SQL: the relation with this OID (a column of the query) is not a member of an extension. */
const notExtRel = (oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`
const notExtProc = (oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`

/** The schema snapshot of a database, as sorted lines. `roleName` is the role whose table privileges are listed. */
export async function schemaSnapshot(c: pg.ClientBase, roleName: string): Promise<string[]> {
  const lines: string[] = []

  const ext = await c.query(`
    SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1`)
  for (const r of ext.rows as { extname: string; nspname: string }[]) lines.push(`extension ${r.extname} schema=${r.nspname}`)

  const rel = await c.query(`
    SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND ${notExtRel('c.oid')}`)
  for (const r of rel.rows as { relname: string; relkind: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]) {
    lines.push(`relation ${r.relname} kind=${r.relkind} rls=${r.relrowsecurity ? 'on' : 'off'} force=${r.relforcerowsecurity ? 'on' : 'off'}`)
  }

  const col = await c.query(`
    SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS nn,
           a.attidentity AS ident, a.attgenerated AS gen, pg_get_expr(d.adbin, d.adrelid) AS def
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${notExtRel('c.oid')}`)
  for (const r of col.rows as { t: string; col: string; type: string; nn: boolean; ident: string; gen: string; def: string | null }[]) {
    lines.push(`column ${r.t}.${r.col} type=${r.type} notnull=${r.nn ? 'yes' : 'no'} identity=${r.ident || '-'} generated=${r.gen || '-'} default=${r.def === null ? '-' : one(r.def)}`)
  }

  const con = await c.query(`
    SELECT c.relname AS t, con.conname AS name, con.contype AS kind, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
     WHERE c.relnamespace = 'public'::regnamespace AND con.contype IN ('p', 'u', 'f', 'c') AND ${notExtRel('c.oid')}`)
  for (const r of con.rows as { t: string; name: string; kind: string; def: string }[]) {
    lines.push(`constraint ${r.t} ${r.name} kind=${r.kind} ${one(r.def)}`)
  }

  const idx = await c.query(`
    SELECT i.relname AS name, pg_get_indexdef(i.oid) AS def
      FROM pg_index ix
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_class t ON t.oid = ix.indrelid
     WHERE t.relnamespace = 'public'::regnamespace AND ${notExtRel('i.oid')}`)
  for (const r of idx.rows as { name: string; def: string }[]) lines.push(`index ${r.name} ${one(r.def)}`)

  const trg = await c.query(`
    SELECT t.tgname AS name, cl.relname AS tbl, t.tgenabled AS en, pg_get_triggerdef(t.oid) AS def
      FROM pg_trigger t
      JOIN pg_class cl ON cl.oid = t.tgrelid
     WHERE NOT t.tgisinternal AND cl.relnamespace = 'public'::regnamespace AND ${notExtRel('cl.oid')}`)
  // enabled: pg_get_triggerdef does not print it, and ALTER TABLE ... DISABLE TRIGGER changes only this (O origin, D disabled, R, A)
  for (const r of trg.rows as { name: string; tbl: string; en: string; def: string }[]) {
    lines.push(`trigger ${r.name} on ${r.tbl} enabled=${r.en} ${one(r.def)}`)
  }

  // roles (name[]) and the privilege list are aggregated in SQL: node-postgres does not parse name[], and one string is simpler
  const pol = await c.query(`
    SELECT tablename, policyname, cmd, permissive,
           (SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(roles) AS x) AS roles, qual, with_check
      FROM pg_policies WHERE schemaname = 'public'`)
  for (const r of pol.rows as { tablename: string; policyname: string; cmd: string; permissive: string; roles: string; qual: string | null; with_check: string | null }[]) {
    lines.push(`policy ${r.tablename} ${r.policyname} cmd=${r.cmd} permissive=${r.permissive} roles=${r.roles} qual=${r.qual === null ? '-' : one(r.qual)} with_check=${r.with_check === null ? '-' : one(r.with_check)}`)
  }

  const grt = await c.query(`
    SELECT c.relname,
           concat_ws(',',
             CASE WHEN has_table_privilege($1, c.oid, 'SELECT') THEN 'SELECT' END,
             CASE WHEN has_table_privilege($1, c.oid, 'INSERT') THEN 'INSERT' END,
             CASE WHEN has_table_privilege($1, c.oid, 'UPDATE') THEN 'UPDATE' END,
             CASE WHEN has_table_privilege($1, c.oid, 'DELETE') THEN 'DELETE' END,
             CASE WHEN has_table_privilege($1, c.oid, 'TRUNCATE') THEN 'TRUNCATE' END,
             CASE WHEN has_table_privilege($1, c.oid, 'REFERENCES') THEN 'REFERENCES' END,
             CASE WHEN has_table_privilege($1, c.oid, 'TRIGGER') THEN 'TRIGGER' END) AS privs
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${notExtRel('c.oid')}`, [roleName])
  for (const r of grt.rows as { relname: string; privs: string }[]) {
    lines.push(`grant ${r.relname} ${roleName}=${r.privs || 'none'}`)
  }

  const fn = await c.query(`
    SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, p.prokind, p.prosecdef, p.provolatile,
           p.proleakproof, p.proconfig, p.prosrc
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'app') AND ${notExtProc('p.oid')}`)
  for (const r of fn.rows as {
    nspname: string; proname: string; args: string; prokind: string; prosecdef: boolean; provolatile: string
    proleakproof: boolean; proconfig: string[] | null; prosrc: string
  }[]) {
    const hash = createHash('sha256').update(r.prosrc, 'utf8').digest('hex')
    const config = r.proconfig && r.proconfig.length ? [...r.proconfig].sort().join(';') : '-'
    lines.push(`function ${r.nspname}.${r.proname}(${one(r.args)}) kind=${r.prokind} secdef=${r.prosecdef ? 'yes' : 'no'} volatile=${r.provolatile} leakproof=${r.proleakproof ? 'yes' : 'no'} config=${config} prosrc=sha256:${hash}`)
  }

  return lines.sort()
}

/** Lines of a fixture file: every line that is not empty and not a `#` comment. */
export function parseSnapshotFixture(text: string): string[] {
  return text.split('\n').filter((l) => l.length > 0 && !l.startsWith('#')).sort()
}

/**
 * Every difference between the expected and the actual set of lines, both ways: `- line` is in the expected set and missing
 * from the live database (a dropped object), `+ line` is live and not expected (an extra object). Empty means the same set.
 */
export function diffSnapshot(expected: string[], actual: string[]): string[] {
  const e = new Set(expected)
  const a = new Set(actual)
  return [
    ...expected.filter((x) => !a.has(x)).map((x) => `- ${x}`),
    ...actual.filter((x) => !e.has(x)).map((x) => `+ ${x}`),
  ]
}
