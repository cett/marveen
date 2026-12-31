// The catalog readings of one database. Every section is read inside ONE repeatable-read, READ ONLY transaction, so the
// sections describe the same moment, and no statement here can write (PostgreSQL refuses a write in that transaction).
//
// The connection string is never printed and never put on a command line: the caller passes it in (the CLI reads it
// from an environment variable). Every error that leaves this file is rewritten without the password or the URL.
//
// Scope: every user schema (not pg_catalog, information_schema, pg_toast, pg_temp). Objects that belong to an extension
// are left out of the sections, the extension itself is listed in `extensions`. Partition children are left out of
// every section except `partitions`: their structure is the parent's (see the notes below).
import pg from 'pg'
import type { CatalogReading, CatalogRow, SectionName } from './compare.js'

const NS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'`
const notExt = (catalog: 'pg_class' | 'pg_proc' | 'pg_type', oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${catalog}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`
const grantee = (col: string): string => `CASE WHEN ${col} = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(${col}) END`

type SqlSection = Exclude<SectionName, 'seed-rows' | 'partitions'>

/** One SELECT per section, returning `key` and `value` text. Keys name the object; values are its definition. */
const SQL: Record<SqlSection, string> = {
  tables: `
    SELECT 'table ' || n.nspname || '.' || c.relname AS key,
           'kind=' || c.relkind::text || ' rls=' || c.relrowsecurity::text || ' force=' || c.relforcerowsecurity::text
           || ' persistence=' || c.relpersistence::text || ' partkey=' || COALESCE(pg_get_partkeydef(c.oid), '-') AS value
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'f') AND NOT c.relispartition AND ${NS} AND ${notExt('pg_class', 'c.oid')}`,

  columns: `
    SELECT 'column ' || n.nspname || '.' || c.relname || '.' || a.attname AS key,
           'pos=' || ROW_NUMBER() OVER (PARTITION BY a.attrelid ORDER BY a.attnum)::text
           || ' type=' || format_type(a.atttypid, a.atttypmod)
           || ' notnull=' || a.attnotnull::text || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
           || ' default=' || COALESCE(pg_get_expr(d.adbin, d.adrelid), '-')
           || ' collation=' || COALESCE(col.collname, '-') AS value
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN pg_collation col ON col.oid = a.attcollation AND a.attcollation NOT IN (0, 100)
     WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
       AND NOT c.relispartition AND ${NS} AND ${notExt('pg_class', 'c.oid')}`,

  constraints: `
    SELECT 'constraint ' || n.nspname || '.' || c.relname || '.' || co.conname AS key,
           'type=' || co.contype::text || ' def=' || pg_get_constraintdef(co.oid)
           || ' deferrable=' || co.condeferrable::text || ' deferred=' || co.condeferred::text
           || ' validated=' || co.convalidated::text AS value
      FROM pg_constraint co
      JOIN pg_class c ON c.oid = co.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${NS} AND NOT c.relispartition AND ${notExt('pg_class', 'c.oid')}`,

  indexes: `
    SELECT 'index ' || n.nspname || '.' || ci.relname AS key,
           'table=' || ct.relname || ' def=' || pg_get_indexdef(i.indexrelid)
           || ' valid=' || i.indisvalid::text || ' ready=' || i.indisready::text AS value
      FROM pg_index i
      JOIN pg_class ci ON ci.oid = i.indexrelid
      JOIN pg_class ct ON ct.oid = i.indrelid
      JOIN pg_namespace n ON n.oid = ci.relnamespace
     WHERE ${NS} AND NOT ci.relispartition AND NOT ct.relispartition AND ${notExt('pg_class', 'ci.oid')}`,

  sequences: `
    SELECT 'sequence ' || n.nspname || '.' || c.relname AS key,
           'type=' || format_type(s.seqtypid, NULL) || ' start=' || s.seqstart::text || ' inc=' || s.seqincrement::text
           || ' min=' || s.seqmin::text || ' max=' || s.seqmax::text || ' cache=' || s.seqcache::text
           || ' cycle=' || s.seqcycle::text
           || ' position=' || COALESCE(pg_sequence_last_value(c.oid::regclass)::text, 'not called') AS value
      FROM pg_sequence s
      JOIN pg_class c ON c.oid = s.seqrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${NS} AND ${notExt('pg_class', 'c.oid')}`,

  types: `
    SELECT 'enum ' || n.nspname || '.' || t.typname AS key,
           'labels=' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS value
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      JOIN pg_enum e ON e.enumtypid = t.oid
     WHERE ${NS} AND ${notExt('pg_type', 't.oid')}
     GROUP BY n.nspname, t.typname
    UNION ALL
    SELECT 'domain ' || n.nspname || '.' || t.typname,
           'base=' || format_type(t.typbasetype, t.typtypmod) || ' notnull=' || t.typnotnull::text
           || ' default=' || COALESCE(t.typdefault, '-')
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype = 'd' AND ${NS} AND ${notExt('pg_type', 't.oid')}
    UNION ALL
    SELECT 'domain-constraint ' || n.nspname || '.' || t.typname || '.' || co.conname,
           'def=' || pg_get_constraintdef(co.oid)
      FROM pg_constraint co
      JOIN pg_type t ON t.oid = co.contypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE co.contypid <> 0 AND ${NS}
    UNION ALL
    SELECT 'composite ' || n.nspname || '.' || c.relname,
           'attrs=' || string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attnum)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE c.relkind = 'c' AND ${NS}
     GROUP BY n.nspname, c.relname`,

  views: `
    SELECT 'view ' || n.nspname || '.' || c.relname AS key,
           'kind=' || c.relkind::text || ' def=' || pg_get_viewdef(c.oid, true) AS value
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('v', 'm') AND ${NS} AND ${notExt('pg_class', 'c.oid')}`,

  functions: `
    SELECT 'function ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS key,
           'kind=' || p.prokind::text || ' lang=' || l.lanname || ' secdef=' || p.prosecdef::text
           || ' volatile=' || p.provolatile::text || ' leakproof=' || p.proleakproof::text || ' strict=' || p.proisstrict::text
           || ' parallel=' || p.proparallel::text || ' config=' || COALESCE(array_to_string(p.proconfig, ','), '-')
           || ' returns=' || CASE WHEN p.prokind <> 'p' THEN pg_get_function_result(p.oid) ELSE '-' END
           || ' def=' || CASE WHEN p.prokind IN ('f', 'p') THEN pg_get_functiondef(p.oid) ELSE '-' END AS value
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang
     WHERE ${NS} AND ${notExt('pg_proc', 'p.oid')}`,

  triggers: `
    SELECT 'trigger ' || n.nspname || '.' || c.relname || '.' || t.tgname AS key,
           'def=' || pg_get_triggerdef(t.oid) || ' enabled=' || t.tgenabled::text AS value
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND ${NS} AND NOT c.relispartition AND ${notExt('pg_class', 'c.oid')}`,

  policies: `
    SELECT 'policy ' || n.nspname || '.' || c.relname || '.' || p.polname AS key,
           'cmd=' || p.polcmd::text || ' permissive=' || p.polpermissive::text
           || ' roles=' || COALESCE(array_to_string(ARRAY(
                SELECT CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END FROM unnest(p.polroles) AS r ORDER BY 1), ','), '-')
           || ' qual=' || COALESCE(pg_get_expr(p.polqual, p.polrelid), '-')
           || ' check=' || COALESCE(pg_get_expr(p.polwithcheck, p.polrelid), '-') AS value
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE ${NS} AND NOT c.relispartition AND ${notExt('pg_class', 'c.oid')}`,

  ownership: `
    SELECT 'owner relation ' || n.nspname || '.' || c.relname AS key, pg_get_userbyid(c.relowner) AS value
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S') AND ${NS} AND NOT c.relispartition AND ${notExt('pg_class', 'c.oid')}
    UNION ALL
    SELECT 'owner function ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
           pg_get_userbyid(p.proowner)
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE ${NS} AND ${notExt('pg_proc', 'p.oid')}
    UNION ALL
    SELECT 'owner type ' || n.nspname || '.' || t.typname, pg_get_userbyid(t.typowner)
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype IN ('e', 'd') AND ${NS} AND ${notExt('pg_type', 't.oid')}
    UNION ALL
    SELECT 'owner schema ' || n.nspname, pg_get_userbyid(n.nspowner)
      FROM pg_namespace n
     WHERE ${NS}`,

  grants: `
    SELECT 'grant relation ' || n.nspname || '.' || c.relname || ' ' || a.privilege_type
           || ' to ' || ${grantee('a.grantee')} || ' by ' || pg_get_userbyid(a.grantor)
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END AS key,
           '' AS value
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(c.relacl) AS a
     WHERE c.relacl IS NOT NULL AND ${NS} AND NOT c.relispartition AND ${notExt('pg_class', 'c.oid')}
    UNION ALL
    SELECT 'grant column ' || n.nspname || '.' || c.relname || '.' || att.attname || ' ' || a.privilege_type
           || ' to ' || ${grantee('a.grantee')} || ' by ' || pg_get_userbyid(a.grantor)
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END,
           ''
      FROM pg_attribute att
      JOIN pg_class c ON c.oid = att.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(att.attacl) AS a
     WHERE att.attacl IS NOT NULL AND NOT att.attisdropped AND ${NS} AND NOT c.relispartition AND ${notExt('pg_class', 'c.oid')}
    UNION ALL
    SELECT 'grant schema ' || n.nspname || ' ' || a.privilege_type
           || ' to ' || ${grantee('a.grantee')} || ' by ' || pg_get_userbyid(a.grantor)
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END,
           ''
      FROM pg_namespace n
      CROSS JOIN LATERAL aclexplode(n.nspacl) AS a
     WHERE n.nspacl IS NOT NULL AND ${NS}
    UNION ALL
    SELECT 'grant type ' || n.nspname || '.' || t.typname || ' ' || a.privilege_type
           || ' to ' || ${grantee('a.grantee')} || ' by ' || pg_get_userbyid(a.grantor)
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END,
           ''
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      CROSS JOIN LATERAL aclexplode(t.typacl) AS a
     WHERE t.typacl IS NOT NULL AND ${NS} AND ${notExt('pg_type', 't.oid')}
    UNION ALL
    SELECT 'grant function ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ') '
           || a.privilege_type || ' to ' || ${grantee('a.grantee')} || ' by ' || pg_get_userbyid(a.grantor)
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END,
           ''
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(p.proacl) AS a
     WHERE p.proacl IS NOT NULL AND ${NS} AND ${notExt('pg_proc', 'p.oid')}
    UNION ALL
    SELECT 'grant database ' || a.privilege_type || ' to ' || ${grantee('a.grantee')} || ' by ' || pg_get_userbyid(a.grantor)
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END,
           ''
      FROM pg_database d
      CROSS JOIN LATERAL aclexplode(d.datacl) AS a
     WHERE d.datname = current_database() AND d.datacl IS NOT NULL`,

  'default-privileges': `
    SELECT 'default-acl role=' || pg_get_userbyid(d.defaclrole) || ' schema=' || COALESCE(n.nspname, '*')
           || ' objtype=' || d.defaclobjtype::text || ' ' || a.privilege_type || ' to ' || ${grantee('a.grantee')}
           || CASE WHEN a.is_grantable THEN ' with grant option' ELSE '' END AS key,
           '' AS value
      FROM pg_default_acl d
      LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN LATERAL aclexplode(d.defaclacl) AS a`,

  extensions: `
    SELECT 'extension ' || e.extname AS key,
           'version=' || e.extversion || ' schema=' || n.nspname || ' relocatable=' || e.extrelocatable::text AS value
      FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`,

  'text-search': `
    SELECT 'ts-config ' || n.nspname || '.' || c.cfgname AS key,
           'parser=' || pn.nspname || '.' || p.prsname || ' maps=' || COALESCE((
             SELECT string_agg(m.maptokentype::text || '>' || dn.nspname || '.' || d.dictname || '#' || m.mapseqno::text,
                               ' ' ORDER BY m.maptokentype, m.mapseqno)
               FROM pg_ts_config_map m
               JOIN pg_ts_dict d ON d.oid = m.mapdict
               JOIN pg_namespace dn ON dn.oid = d.dictnamespace
              WHERE m.mapcfg = c.oid), '-') AS value
      FROM pg_ts_config c
      JOIN pg_namespace n ON n.oid = c.cfgnamespace
      JOIN pg_ts_parser p ON p.oid = c.cfgparser
      JOIN pg_namespace pn ON pn.oid = p.prsnamespace
     WHERE ${NS}
    UNION ALL
    SELECT 'ts-dict ' || n.nspname || '.' || d.dictname,
           'template=' || tn.nspname || '.' || t.tmplname || ' options=' || COALESCE(d.dictinitoption, '-') AS value
      FROM pg_ts_dict d
      JOIN pg_namespace n ON n.oid = d.dictnamespace
      JOIN pg_ts_template t ON t.oid = d.dicttemplate
      JOIN pg_namespace tn ON tn.oid = t.tmplnamespace
     WHERE ${NS}`,

  settings: `
    SELECT 'role-setting role=' || CASE WHEN s.setrole = 0 THEN '*' ELSE pg_get_userbyid(s.setrole) END
           || ' database=' || CASE WHEN s.setdatabase = 0 THEN 'all' ELSE 'this' END AS key,
           array_to_string(s.setconfig, ',') AS value
      FROM pg_db_role_setting s
     WHERE s.setdatabase = 0 OR s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())`,
}

/** Partition children, read on their own: the key is parent and child, the value is the bound. Normalized in JS (rule P1). */
const SQL_PARTITIONS = `
    SELECT 'partition ' || n.nspname || '.' || c.relname || ' ' || cn.nspname || '.' || ch.relname AS key,
           COALESCE(pg_get_expr(ch.relpartbound, ch.oid), '-') AS value
      FROM pg_class ch
      JOIN pg_inherits i ON i.inhrelid = ch.oid
      JOIN pg_class c ON c.oid = i.inhparent
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_namespace cn ON cn.oid = ch.relnamespace
     WHERE ch.relispartition AND ch.relkind IN ('r', 'p', 'f')
       AND ${NS.replace(/n\.nspname/g, 'cn.nspname')} AND ${notExt('pg_class', 'ch.oid')}`

const SQL_TABLES_FOR_SEEDS = `
    SELECT n.nspname AS s, c.relname AS t, c.oid::text AS oid, c.relkind AS k
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${NS} AND ${notExt('pg_class', 'c.oid')}
     ORDER BY 1, 2`

// Rule T1: a timestamp column, or an integer column named as a time (_at, _ms, _time, _epoch, or `at`), is normalized in
// the seed-row text (see timeColumnValueSql): the value of the time is dropped, its NULL / 0 / set state is kept.
const SQL_TIME_COLUMNS = `
    SELECT a.attname AS col FROM pg_attribute a
     WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped
       AND (a.atttypid IN ('timestamp'::regtype, 'timestamptz'::regtype)
            OR (a.atttypid IN ('int2'::regtype, 'int4'::regtype, 'int8'::regtype)
                AND (a.attname ~ '_(at|ms|time|epoch)$' OR a.attname = 'at')))
     ORDER BY a.attnum`

const SQL_CHILD_COUNT = `
    SELECT count(*)::text AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relispartition AND c.relkind IN ('r', 'p', 'f') AND ${NS}`

/**
 * Rule T1, normalized (not removed): the JSON value of one time column of the row `x`. NULL stays null, 0 stays 0, anything
 * else becomes "set". A removed column hid real values (a tenant shipped disabled, a 0 that means "never exported"); this
 * keeps the state that matters and drops only the value of the time itself.
 */
export function timeColumnValueSql(col: string): string {
  const ref = `x.${q(col)}`
  return `CASE WHEN ${ref} IS NULL THEN 'null'::jsonb WHEN ${ref}::text = '0' THEN '0'::jsonb ELSE '"set"'::jsonb END`
}

export interface ReadingNotes {
  /** rule T1: time columns normalized in seed-rows (NULL, 0 or set; qualified names) */
  timeColumnsNormalized: string[]
  /** partition children, which are compared through `partitions` only */
  partitionChildren: number
  /** tables whose rows were read for `seed-rows` */
  seedTables: number
  /** rows read for `seed-rows`, all tables together (per-table counts are not printed: the content is not shown) */
  seedRows: number
  /** catalog-only run: no row of any user table was read, `seed-rows` is skipped (not compared) */
  catalogOnly: boolean
}

export interface ReadOptions {
  /**
   * Catalog-only: the catalogs are read, no row of any table is. The seed-rows section is not read at all, so the run
   * does not need SELECT on any user table, and its result is not a full match (the compare reports it as skipped).
   */
  catalogOnly?: boolean
}

export interface DatabaseReading {
  reading: CatalogReading
  notes: ReadingNotes
  /** SHOW transaction_read_only inside the reading transaction: always 'on', or the reading is refused */
  transactionReadOnly: string
}

const q = (ident: string): string => `"${ident.replace(/"/g, '""')}"`


/**
 * Rule P1: a partition child is compared by its parent, its bound and its name with the date part normalized, so a
 * database built on one side of a month boundary (`events_2026_12`) matches the other (`events_2027_01`). The number of
 * partitions and the bound's shape still count; only the dates do not.
 */
export function normalizePartitionName(child: string): string {
  return child.replace(/_(\d{4})_?(\d{2})$/, '_<period>')
}

export function normalizePartitionBound(bound: string): string {
  return bound.replace(/'\d{4}-\d{2}-\d{2}[^']*'/g, "'<date>'")
}

export function normalizePartitionRow(row: CatalogRow): CatalogRow {
  // key: "partition <parent> <child>"; names carry no spaces (PostgreSQL quoting is not used for them here)
  const [head, parent, child] = row.key.split(' ')
  if (head !== 'partition' || parent === undefined || child === undefined) return row
  return { key: `partition ${parent} ${normalizePartitionName(child)}`, value: normalizePartitionBound(row.value) }
}

/** The connection error without its password or its URL: a message that names only what failed. */
function redacted(err: unknown, connectionString: string): Error {
  let message = err instanceof Error ? err.message : String(err)
  let password = ''
  try {
    password = decodeURIComponent(new URL(connectionString).password)
  } catch {
    password = ''
  }
  if (password) message = message.split(password).join('***')
  message = message.split(connectionString).join('<connection string>')
  return new Error(message)
}

/**
 * Reads every section of one database. The connection string is used for the connection only, and the error text of any
 * failure is redacted (password and URL removed).
 */
export async function readDatabase(connectionString: string, opts: ReadOptions = {}): Promise<DatabaseReading> {
  const catalogOnly = opts.catalogOnly === true
  const client = new pg.Client({ connectionString })
  try {
    await client.connect()
  } catch (err) {
    throw redacted(err, connectionString)
  }
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    // Row-level security would otherwise filter the rows read here, silently, for a role that is not the owner: with it
    // off, PostgreSQL raises an error on a table whose policy would apply, and the run fails instead of comparing part of a table.
    await client.query('SET LOCAL row_security = off')
    const ro = (await client.query<{ transaction_read_only: string }>('SHOW transaction_read_only')).rows[0]?.transaction_read_only
    if (ro !== 'on') throw new Error('the reading transaction is not read-only: refusing to read')

    const reading = {} as Record<SectionName, CatalogRow[]>
    for (const name of Object.keys(SQL) as SqlSection[]) {
      const res = await client.query<{ key: string; value: string | null }>(SQL[name])
      reading[name] = res.rows.map((r) => ({ key: String(r.key), value: r.value === null ? '' : String(r.value) }))
    }
    const partitions = await client.query<{ key: string; value: string }>(SQL_PARTITIONS)
    reading.partitions = partitions.rows.map((r) => normalizePartitionRow({ key: r.key, value: r.value }))

    // Rule T1 and the seed rows: every table's rows, read whole, as their JSON text. A time column is normalized, not
    // removed: NULL stays NULL, 0 stays 0, anything else becomes the word set (see timeColumnValueSql). The text keeps the
    // renames reachable (a role name or a *_fts name in a value is renamed like any other text), and the report shows
    // only a hash of each row (formatReport), so the row content is not printed.
    const normalized: string[] = []
    const seedRows: CatalogRow[] = []
    let seedTables = 0
    if (catalogOnly) {
      // Catalog-only: no table is queried for its rows, so no SELECT on any user table is needed. The section stays
      // empty here and the compare marks it as skipped; it is never reported as an empty-but-matching section.
      reading['seed-rows'] = []
    } else {
      const tables = await client.query<{ s: string; t: string; oid: string; k: string }>(SQL_TABLES_FOR_SEEDS)
      seedTables = tables.rows.length
      for (const tbl of tables.rows) {
        const ts = await client.query<{ col: string }>(SQL_TIME_COLUMNS, [tbl.oid])
        const cols = ts.rows.map((r) => r.col)
        for (const col of cols) normalized.push(`${tbl.s}.${tbl.t}.${col}`)
        // a partitioned parent is read with its children's rows (plain FROM), a plain table without its inheritance children (ONLY)
        const from = tbl.k === 'p' ? `${q(tbl.s)}.${q(tbl.t)}` : `ONLY ${q(tbl.s)}.${q(tbl.t)}`
        const rowJson = cols.length === 0 ? 'to_jsonb(x)' : `(to_jsonb(x) || jsonb_build_object(${cols.map((c) => `'${c.replace(/'/g, "''")}', ${timeColumnValueSql(c)}`).join(', ')}))`
        const rows = await client.query<{ r: string }>(`SELECT ${rowJson}::text AS r FROM ${from} AS x`)
        for (const r of rows.rows) seedRows.push({ key: `seed ${tbl.s}.${tbl.t}`, value: r.r })
      }
      reading['seed-rows'] = seedRows
    }

    const children = await client.query<{ n: string }>(SQL_CHILD_COUNT)
    await client.query('ROLLBACK')
    return {
      reading: reading as CatalogReading,
      transactionReadOnly: ro,
      notes: {
        timeColumnsNormalized: normalized.sort(),
        partitionChildren: Number(children.rows[0]?.n ?? 0),
        seedTables,
        seedRows: seedRows.length,
        catalogOnly,
      },
    }
  } catch (err) {
    throw redacted(err, connectionString)
  } finally {
    await client.end().catch(() => undefined)
  }
}
