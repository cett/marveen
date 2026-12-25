// SQL fragments for the constructs that need more than a plain spelling: the local day and month of an epoch, the
// ASCII-only case folding, the row and advisory locks.
//
// The fragments take SQL TEXT (a column, a placeholder such as `?` or `@nowSec`) and return SQL text. They are not for
// user input: every argument is a literal of the calling module. They must not call the database.
//
// Each fragment has a cell on a real server (src/__tests__/pg/dialect*.pg.test.ts), including the edges named below.

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOWER = 'abcdefghijklmnopqrstuvwxyz'

/** An IANA zone name as it goes into SQL text: letters, digits, `_`, `+`, `-` and `/` segments, no empty segment, no `..`. */
const ZONE_NAME = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/

/**
 * The zone of this process (Intl, which follows TZ when it is set), named explicitly in the SQL so the server converts in
 * the SAME zone. The name is checked against ZONE_NAME before it can enter SQL text; a name that PostgreSQL does not know
 * fails loudly in the cell on a real server (pg_timezone_names), not as a wrong day.
 */
export function localTimeZone(): string {
  return checkZoneName(Intl.DateTimeFormat().resolvedOptions().timeZone)
}

/** Returns `zone` when it is a plain IANA zone name (safe to put inside SQL quotes), throws otherwise. */
export function checkZoneName(zone: unknown): string {
  if (typeof zone !== 'string' || zone.length > 64 || !ZONE_NAME.test(zone)) {
    throw new Error(`dialect: the time zone ${JSON.stringify(zone)} is not a plain IANA zone name`)
  }
  return zone
}

/**
 * The local calendar day ('YYYY-MM-DD') of an epoch-seconds expression: the instant converted to the process zone, then
 * formatted. Edges: the 23 h and 25 h days of a DST change (the day label follows the local wall clock, not 24 h blocks),
 * an instant late on the last day of a month in UTC that is already the next day locally, NULL (stays NULL).
 */
export function epochLocalDate(x: string): string {
  return `to_char(to_timestamp((${x})::double precision) AT TIME ZONE '${localTimeZone()}', 'YYYY-MM-DD')`
}

/** The local month ('YYYY-MM') of an epoch-seconds expression, in the process zone. Same edges as epochLocalDate. */
export function epochLocalMonth(x: string): string {
  return `to_char(to_timestamp((${x})::double precision) AT TIME ZONE '${localTimeZone()}', 'YYYY-MM')`
}

/** `translate()` folding A-Z to a-z and nothing else (ASCII only), unlike lower(). */
function asciiFold(x: string): string {
  return `translate(${x}, '${UPPER}', '${LOWER}')`
}

/**
 * `a = b` ignoring ASCII case: both sides folded by asciiFold, so 'A' = 'a' but 'Ő' <> 'ő'. NULL on either side is
 * unknown (not true, not false). Equality only: no index use without an expression index.
 */
export function eqNoCase(a: string, b: string): string {
  return `${asciiFold(a)} = ${asciiFold(b)}`
}

/**
 * An ORDER BY term that sorts by bytes after the ASCII fold. A plain ORDER BY uses the database collation (en_US puts
 * punctuation, '_' and accents elsewhere), so the folded value gets COLLATE "C" (byte order). Names that tie after the
 * fold (Ab and ab) need a tie-break that is byte order too: write
 * `ORDER BY ${orderNoCase('c')}, ${orderBytes('c')}, id` at the call site.
 *
 * This is true for VALUES only. NULL sorts last in an ascending order by default: for a nullable column write
 * `NULLS FIRST` or `NULLS LAST` after the term at the call site. A NOT NULL column (dashboard_users.username) needs
 * nothing.
 */
export function orderNoCase(col: string): string {
  return `${asciiFold(col)} COLLATE "C"`
}

/** An ORDER BY term in byte order (COLLATE "C"). */
export function orderBytes(col: string): string {
  return `${col} COLLATE "C"`
}

/**
 * `col LIKE param ESCAPE '\'` ignoring ASCII case. LIKE is case sensitive and ILIKE is no answer (it folds with lower(),
 * so it also folds non-ASCII: 'Ő' would match 'ő'). So BOTH sides go through asciiFold: the parameter may be any pattern
 * (no pre-folding in JS), and the fold touches letters only, so the wildcards (% and _) and the backslash escape stay
 * intact. The fragment returns the LIKE and its ESCAPE clause together: an ESCAPE-less shape cannot be written, so a user
 * text always goes through likeContains / likePrefix (db/like.ts) and a "%" or "_" in it stays a literal. NULL on either
 * side is unknown. No index use without an expression index (same as eqNoCase).
 */
export function likeNoCase(col: string, param: string): string {
  return `${asciiFold(col)} LIKE ${asciiFold(param)} ESCAPE '\\'`
}

/**
 * The match of a FREE-TEXT search: `col LIKE param ESCAPE '\'` ignoring case, accented letters included, so 'őz'
 * finds 'Őz'. The accent itself still counts ('oz' does not find 'őz'), and % / _ stay literal as in likeNoCase.
 * NOT for identifier matches (keys, refs, user names, the purge of a peer's messages): those keep likeNoCase /
 * eqNoCase, where 'Őr' and 'őr' are two different names.
 * Limit: lower() follows the database's LC_CTYPE. Under C / POSIX only ASCII folds (the preflight warns about such a
 * database).
 */
export function searchNoCase(col: string, param: string): string {
  return `lower(${col}) LIKE lower(${param}) ESCAPE '\\'`
}

/**
 * The distinct values of `col` within a group as one comma separated text (an aggregate: use it in a GROUP BY query).
 * NULLs are skipped and a group with no value is NULL; an integer column comes out as its decimal text; an empty string is
 * a value and counts. The values come sorted (DISTINCT sorts), and a value that contains a comma is indistinguishable
 * from two values.
 */
export function groupConcatDistinct(col: string): string {
  return `string_agg(DISTINCT (${col})::text, ',')`
}

/**
 * The row lock of a SELECT. It is the LAST clause of the statement (after ORDER BY and LIMIT). Inside a transaction body
 * only: a lock taken outside one is released at once.
 */
export function forUpdate(): string {
  return 'FOR UPDATE'
}

/**
 * The weaker row lock of a SELECT whose rows are UPDATEd (no key column) later in the transaction. It is the lock such an
 * UPDATE takes anyway, taken at the read. Unlike forUpdate it does not hold up an insert that references the row (the
 * foreign key check takes FOR KEY SHARE), so it adds no wait and no deadlock with the writers of child rows. Same
 * placement rules as forUpdate.
 */
export function forNoKeyUpdate(): string {
  return 'FOR NO KEY UPDATE'
}

const ADVISORY_KEY = /^[a-z0-9:_-]+$/

/**
 * A transaction-scoped advisory lock, as the SQL text of ONE statement the caller runs first in the transaction: the lock is
 * held until COMMIT or ROLLBACK and another transaction on the same key waits for it. The key is a literal of the calling
 * module (lower-case letters, digits, ':', '_', '-'), checked here, never user input.
 */
export function advisoryLockSql(key: string): string {
  if (!ADVISORY_KEY.test(key)) throw new Error(`dialect: the advisory lock key ${JSON.stringify(key)} is not a plain key`)
  return `SELECT pg_advisory_xact_lock(hashtext('${key}'))`
}

/**
 * The advisory key prefixes of the keyed locks. A keyed lock's key is the prefix plus the caller's id, so the modules that
 * lock on their own ids (one module, one prefix) cannot collide with each other. The list is checked: a prefix that is not
 * on it is refused, so no caller can invent a key space by accident.
 */
export const ADVISORY_PREFIXES = ['bgtask:', 'approval:', 'channel:', 'skill-usage:', 'apitoken:', 'import:', 'sysconfig:', 'workspace-doc:'] as const
export type AdvisoryPrefix = (typeof ADVISORY_PREFIXES)[number]

/**
 * A transaction-scoped advisory lock on a keyed value, as ONE statement the caller runs first in the transaction, bound to
 * the prefix plus the id. The id is a bound parameter, never part of the statement text, so no id can change the SQL.
 */
export function advisoryLockKeyed(prefix: AdvisoryPrefix, id: string): { sql: string; params: string[] } {
  if (!(ADVISORY_PREFIXES as readonly string[]).includes(prefix)) {
    throw new Error(`dialect: the advisory key prefix ${JSON.stringify(prefix)} is not a known prefix`)
  }
  return { sql: 'SELECT pg_advisory_xact_lock(hashtext(?))', params: [prefix + id] }
}

/**
 * The id of a keyed lock built from several parts (an agent and a tenant and a category, an agent and a skill). The parts are
 * joined as a JSON array, so the separator cannot be part of a value: ['a:b', 'c'] and ['a', 'b:c'] are different ids. Every
 * composite keyed lock uses this helper, never its own join.
 */
export function advisoryKeyOf(...parts: string[]): string {
  return JSON.stringify(parts)
}
