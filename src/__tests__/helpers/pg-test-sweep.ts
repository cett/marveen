// Sweep of the databases a dead PG test run left behind (called from src/__tests__/pg/global-setup.ts).
//
// Every PG test file works in its own database `marveen_t_<pid>_<10 hex>`, cloned from a template `marveen_tpl_<16 hex>`
// (see pg-test-db.ts). createPgTestDb's close() drops the per-file database, so a run that finished leaves nothing; the
// leftovers on the test server come from runs that DIED before the teardown (kill, timeout, Ctrl-C, sleep). Templates are
// by design never reused once the baseline hash changes and nothing drops them. Without a sweep both pile up (hundreds of
// databases, about a gigabyte of templates).
//
// What is swept, and only under the same advisory lock createPgTestDb and dropPgTemplate take (so a sweep never lands
// between another file's "the template exists" check and its CREATE DATABASE ... TEMPLATE):
//   (a) a per-file database whose pid is no longer alive on THIS host and that has no session: plain DROP DATABASE
//       (no FORCE: a database somebody still uses is refused by the server and left alone);
//   (b) a template that is not the current default template, is older than TEMPLATE_MAX_AGE_MS and has no session.
// Only when the server is on this host (localhost, 127.0.0.1, ::1 or a unix socket): a pid means nothing for a database
// that a process on ANOTHER host created, so a remote server is never swept.
//
// The sweep NEVER fails the run: any problem is one warning and the run goes on.
import pg from 'pg'
import { LOCK_KEY, listBaselineFiles, templateName } from './pg-test-db.js'

export const TEMPLATE_MAX_AGE_MS = 7 * 24 * 3600 * 1000
const RUN_DB = /^marveen_t_([0-9]+)_[0-9a-f]{10}$/
const TEMPLATE_DB = /^marveen_tpl_[0-9a-f]{16}$/
const LOCAL_HOSTS = new Set(['', 'localhost', '127.0.0.1', '[::1]', '::1'])

const quote = (ident: string): string => `"${ident.replace(/"/g, '""')}"`

/** True when the admin URL names a server on this host (a pid then means something). A URL that does not parse is not local. */
export function isLocalServerUrl(url: string): boolean {
  try {
    const u = new URL(url)
    const socketDir = u.searchParams.get('host')
    if (socketDir) return socketDir.startsWith('/')
    return LOCAL_HOSTS.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** True unless the pid is certainly gone: ESRCH is dead, EPERM (another user's process) is alive. */
export function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export interface SweepOptions {
  /** Admin URL of the test server. */
  url: string
  /** Name of the current default template (never swept). Default: the template of the checked-in baseline. */
  currentTemplate?: string
  /** Test seam: is this pid alive? Default: process.kill(pid, 0). */
  isPidAlive?: (pid: number) => boolean
  /** Test seam: age of a template in ms, null when unknown (then it is kept). Default: pg_stat_file on its PG_VERSION. */
  templateAgeMs?: (datname: string, oid: number) => Promise<number | null>
  /** Test seam: restrict the sweep to the names this returns true for (a test must not sweep the server's real leftovers). */
  filter?: (datname: string) => boolean
  maxTemplateAgeMs?: number
}

export interface SweepResult {
  runDatabases: number
  templates: number
  /** Why nothing was swept, or null when the sweep ran. */
  skipped: 'remote' | null
}

/** Age of a template's data directory in ms; null when unknown (the caller then keeps the template). Exported for its test. */
export async function defaultTemplateAgeMs(admin: Pick<pg.Client, 'query'>, oid: number): Promise<number | null> {
  try {
    const r = await admin.query<{ t: string | null }>(
      "SELECT extract(epoch FROM (pg_stat_file('base/' || $1::text || '/PG_VERSION')).modification)::float8 AS t", [String(oid)])
    const t = r.rows[0]?.t
    return t == null ? null : Date.now() - Number(t) * 1000
  } catch {
    return null // no right to read the data directory: the age is unknown, the template stays
  }
}

/**
 * Drops the stale databases; resolves with what it dropped. Never throws: a failure is one console.warn and the counts
 * so far. Does nothing (and connects nowhere) for a server that is not on this host.
 */
export async function sweepStalePgTestDatabases(opts: SweepOptions): Promise<SweepResult> {
  const result: SweepResult = { runDatabases: 0, templates: 0, skipped: null }
  if (!isLocalServerUrl(opts.url)) return { ...result, skipped: 'remote' }
  const alive = opts.isPidAlive ?? pidIsAlive
  const maxAge = opts.maxTemplateAgeMs ?? TEMPLATE_MAX_AGE_MS
  const admin = new pg.Client({ connectionString: opts.url, connectionTimeoutMillis: 10000, statement_timeout: 60000 })
  try {
    await admin.connect()
    const currentTemplate = opts.currentTemplate ?? templateName(listBaselineFiles())
    await admin.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_KEY])
    try {
      const { rows } = await admin.query<{ datname: string; oid: number; sessions: number }>(
        `SELECT d.datname, d.oid::int AS oid,
                (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS sessions
           FROM pg_database d
          WHERE d.datname ~ '^marveen_t_[0-9]+_[0-9a-f]{10}$' OR d.datname ~ '^marveen_tpl_[0-9a-f]{16}$'`)
      for (const row of rows) {
        if (opts.filter && !opts.filter(row.datname)) continue
        if (row.sessions > 0) continue
        const run = RUN_DB.exec(row.datname)
        if (run) {
          if (alive(Number(run[1]))) continue
        } else if (TEMPLATE_DB.test(row.datname)) {
          if (row.datname === currentTemplate) continue
          const age = await (opts.templateAgeMs ? opts.templateAgeMs(row.datname, row.oid) : defaultTemplateAgeMs(admin, row.oid))
          if (age == null || age < maxAge) continue
        } else {
          continue
        }
        try {
          await admin.query(`DROP DATABASE IF EXISTS ${quote(row.datname)}`) // no FORCE: a database in use is refused
          if (run) result.runDatabases++
          else result.templates++
        } catch {
          // somebody connected between the listing and the drop: leave it, the next run sweeps it
        }
      }
    } finally {
      await admin.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_KEY]).catch(() => undefined)
    }
  } catch (err) {
    console.warn(`pg test sweep skipped: ${(err as Error).message}`)
  } finally {
    await admin.end().catch(() => undefined)
  }
  return result
}

/** The line global-setup prints after a sweep. */
export const sweepSummary = (r: SweepResult): string => `swept ${r.runDatabases} run databases, ${r.templates} templates`
