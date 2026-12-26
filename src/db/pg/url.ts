// Where the production PostgreSQL connection URL comes from (phase 3, step 6c-1).
//
// `MARVEEN_PG_URL` is the single switch of the backend: present = PostgreSQL. Absent = the install entry points REFUSE (this
// build is PostgreSQL-only, see assertPgOnlyEntry below). This build has no SQLite engine: the only SQLite left here is the
// file name of an old install, which the refusal reports and never opens.
// It is read BEFORE config.ts needs it and never from `system_config` (a database setting cannot name the database
// that holds it). Precedence, the same shape as config.ts's cfg() without its database layer, FIRST NON-EMPTY wins:
//   1. the secret mount (/run/secrets/MARVEEN_PG_URL), so the password stays out of .env,
//   2. process.env (moved out of it at process start by capturePgCredentials(), so children never inherit the URL),
//   3. the .env file of the install.
// An empty or whitespace-only value counts as absent and falls through to the next layer (as cfg() does): a half-edited
// .env line must not switch the backend, and an unset URL and an empty one are the same answer.
//
// This file is a leaf on purpose (env.ts and secret-resolver.ts only): the entry guards below run before config.ts is
// evaluated (src/db/pg/cli-entry.ts, src/index.ts), so nothing here may import a domain module.
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PROJECT_ROOT, STORE_DIR } from '../../paths.js'
import { readEnvFileLayer } from '../../env.js'
import { readSecretLayer } from '../../secret-resolver.js'

/** The PostgreSQL install marker's file name (store/.pg-installed, P-E). Kept here, not imported, so this module stays a leaf. */
const PG_INSTALL_MARKER = '.pg-installed'

export const PG_URL_KEY = 'MARVEEN_PG_URL'

/**
 * The second URL of the boot split: the connection the schema step migrates with (the owner of the objects), used for
 * that one step and then ended. The serving pool is never built from it. Resolved through the same three layers as
 * `MARVEEN_PG_URL`; absent = the boot only checks that the schema is current and never changes it.
 */
export const PG_MIGRATE_URL_KEY = 'MARVEEN_PG_MIGRATE_URL'

/** Set to '1' at process start when a serving URL was captured: a non-secret marker for the children (see capturePgCredentials). */
export const PG_CONFIGURED_KEY = 'MARVEEN_PG_CONFIGURED'

/**
 * The values of the two keys, taken out of `process.env` by `capturePgCredentials()`. A process that spawns children
 * (the agent sessions, tmux, the helpers) passes its environment on, so the keys stay out of it once the snapshot is
 * loaded; this map keeps them for the resolvers that run later in the same process.
 */
const captured = new Map<string, string>()

/**
 * Moves the two PostgreSQL keys out of `process.env` into this module. Call it once, first thing at process start,
 * before anything spawns a child. Synchronous and idempotent. A value is kept only when non-empty after trimming; the
 * key is removed either way, so an empty one does not reach a child either. Never logs a value.
 */
export function capturePgCredentials(): void {
  for (const key of [PG_URL_KEY, PG_MIGRATE_URL_KEY]) {
    const value = process.env[key]?.trim()
    if (value) captured.set(key, value)
    delete process.env[key]
  }
  // A child process cannot read the URL from its environment any more. The marker is not a secret: it says only that
  // this install is configured for PostgreSQL, so an entry point in the child refuses instead of touching the store.
  if (captured.has(PG_URL_KEY)) process.env[PG_CONFIGURED_KEY] = '1'
}

/** Test-only: forgets the captured values, so a cell starts from an empty capture. */
export function resetPgCredentialCaptureForTests(): void {
  captured.clear()
}

/**
 * The exit code of an unreadable layer (EX_TEMPFAIL from sysexits.h): the process did not decide, it may try again. The
 * Linux units restart it (Restart=on-failure; RestartPreventExitStatus lists 78 only). A boot that is still unreadable after
 * the retry budget exits with this code.
 */
export const PG_UNREADABLE_EXIT_CODE = 75

/**
 * Thrown when a layer above the one that would answer cannot be read (G2d). The resolver STOPS there: it never falls through
 * to a lower layer, because the URL of a lower layer may name another database than the one the install is configured for.
 * The message names the layer and the errno code only, never a path, a value or the content of a file.
 */
export class PgUnreadableError extends Error {
  readonly exitCode = PG_UNREADABLE_EXIT_CODE
  readonly layer: 'secret mount' | '.env file'

  constructor(key: string, layer: 'secret mount' | '.env file', code: string) {
    super(
      `${key}: the ${layer} cannot be read (${code}). The database is not guessed: the lower layers are not read, because ` +
        'they may name another database. The process exits with ' +
        `${PG_UNREADABLE_EXIT_CODE} and the supervisor starts it again; fix the mount or the file's permissions if it stays.`,
    )
    this.name = 'PgUnreadableError'
    this.layer = layer
  }
}

/**
 * The three-state resolution of one key. Precedence: the secret mount, then the process environment (captured or live), then
 * the .env file. A layer that is FOUND wins; an ABSENT layer goes on to the next one; an UNREADABLE layer stops the lookup
 * with PgUnreadableError (see the class). The environment value is trimmed and an empty one is absent, as before.
 */
function resolveKeyState(key: string): { state: 'found'; value: string } | { state: 'absent' } {
  const secret = readSecretLayer(key)
  if (secret.state === 'unreadable') throw new PgUnreadableError(key, 'secret mount', secret.code)
  if (secret.state === 'found') return secret
  const fromEnv = (captured.get(key) ?? process.env[key])?.trim()
  if (fromEnv) return { state: 'found', value: fromEnv }
  // lazy: the .env file is read only when the two layers above it said nothing
  const file = readEnvFileLayer(key)
  if (file.state === 'unreadable') throw new PgUnreadableError(key, '.env file', file.code)
  return file.state === 'found' ? file : { state: 'absent' }
}

function resolveKey(key: string): string | undefined {
  const state = resolveKeyState(key)
  return state.state === 'found' ? state.value : undefined
}

/**
 * The configured PostgreSQL URL, or undefined when the install runs on SQLite. Throws PgUnreadableError when a layer above
 * the answer cannot be read: an unreadable layer is never taken for "no URL" (that would open the stale SQLite file).
 * Never logs, never validates.
 */
export function resolvePgUrl(): string | undefined {
  return resolveKey(PG_URL_KEY)
}

/**
 * The configured migration URL, or undefined (the boot then checks the schema and does not migrate). Throws
 * PgUnreadableError like resolvePgUrl. Never logs, never validates.
 */
export function resolvePgMigrateUrl(): string | undefined {
  return resolveKey(PG_MIGRATE_URL_KEY)
}

/** Thrown by the entry guard (assertSqliteEntryAllowed) when the install is configured for PostgreSQL. */
export class SqliteEntryRefusedError extends Error {
  /** EX_CONFIG: "refused on purpose", so a unit can tell it from a crash (see PG_ONLY_EXIT_CODE). */
  readonly exitCode = 78
  /**
   * `unreadable`: the marker says PostgreSQL, but this process cannot read the URL (a child of the scrubbed process).
   * `marker`: the store holds the PostgreSQL install marker (store/.pg-installed, P-E): the install is PostgreSQL whatever
   * the configuration says, and the way back is a written step (decision D3).
   */
  constructor(entry: string, unreadable: boolean | 'marker' = false) {
    super(
      unreadable === 'marker'
        ? `${entry}: the store holds the PostgreSQL install marker (store/.pg-installed), so this install is PostgreSQL, ` +
          'and this entry point refuses to open the stale SQLite file. ' +
          'Put the URL where it lives (see docs/pg-provisioning.md, "Where the URLs live"). ' +
          'This build does not run a PostgreSQL install on SQLite, and removing the URL does not change that: the marker is ' +
          'written only by the PostgreSQL boot (see docs/pg-provisioning.md).'
        : unreadable
        ? `${entry}: the install is configured for PostgreSQL (${PG_CONFIGURED_KEY}=1), but this process cannot read ${PG_URL_KEY}. ` +
          'It would open the stale SQLite file instead of the database the install is configured for. ' +
          'Put the URL in the secret mount or in the 0600 .env file of the install (see docs/pg-provisioning.md, "Where the URLs live").'
        : `${entry}: ${PG_URL_KEY} is set, so this install is PostgreSQL, and this entry point refuses to open the stale SQLite file. ` +
          `The database ${PG_URL_KEY} names is the one this install runs on: start through the PostgreSQL boot.`,
    )
    this.name = 'SqliteEntryRefusedError'
  }
}

/**
 * The refusal of an entry point that finds no PostgreSQL URL: it throws when the install is configured for PostgreSQL
 * anyway (the URL cannot be read, the configured flag is set, or the store marker is present), so the entry never starts
 * on the stale SQLite file. Reached only through assertPgOnlyEntry, which has already seen that no URL resolves.
 */
export function assertSqliteEntryAllowed(entry: string): void {
  if (resolvePgUrl() !== undefined) throw new SqliteEntryRefusedError(entry)
  if (process.env[PG_CONFIGURED_KEY] === '1') throw new SqliteEntryRefusedError(entry, true)
  // decision D3: the store marker of a PostgreSQL install refuses the SQLite entry even when every configuration layer is gone.
  // An unreadable marker counts as present (doubt is PostgreSQL, as in the hooks).
  if (pgInstallMarkerPresent()) throw new SqliteEntryRefusedError(entry, 'marker')
}

/**
 * The exit code of a deliberate boot refusal (EX_CONFIG from sysexits.h). The Linux units list it in
 * `RestartPreventExitStatus`, so a refused boot does not crash-loop; launchd has no such key (see docs/pg-provisioning.md).
 */
export const PG_ONLY_EXIT_CODE = 78

/** The file name of the SQLite install database. Kept here, not imported from db/connection.ts, so this module stays a leaf. */
const SQLITE_DB_FILENAME = 'claudeclaw.db'

/** The last build that can run an install on SQLite: the refusal names it so "stay on SQLite" has a target. */
export const LAST_SQLITE_BUILD_REF = 'last-sqlite-build'

/**
 * What the refusal may say about an existing SQLite file: where it is, how big, when it changed. NEVER its content, and the
 * facts come from `lstat`, which opens nothing (an open would create the -wal/-shm side files).
 */
export interface SqliteFileFacts {
  path: string
  sizeBytes: number | undefined
  mtimeIso: string | undefined
}

/** `undefined` = no file. A file that exists but cannot be stat'ed counts as present, with no size or date: doubt is "an install is here". */
export function sqliteInstallFileFacts(storeDir: string): SqliteFileFacts | undefined {
  const path = join(storeDir, SQLITE_DB_FILENAME)
  try {
    const st = lstatSync(path)
    return { path, sizeBytes: st.size, mtimeIso: st.mtime.toISOString() }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    return { path, sizeBytes: undefined, mtimeIso: undefined }
  }
}

/**
 * Thrown when an install entry point starts with no PostgreSQL URL: this build does not create or open a SQLite install.
 * Nothing was changed when it is thrown: the check runs before any database is touched.
 */
export class PgOnlyRefusedError extends Error {
  readonly exitCode = PG_ONLY_EXIT_CODE
  /** `sqlite-install`: the store holds the SQLite file of an install that must migrate. `no-url`: nothing in the store, the URL is simply not set. */
  readonly reason: 'sqlite-install' | 'no-url'

  constructor(entry: string, file: SqliteFileFacts | undefined) {
    const pointer =
      `Provision PostgreSQL and move the data (docs/pg-provisioning.md; the copy tool is in the build tagged ${LAST_SQLITE_BUILD_REF}), set ${PG_URL_KEY} ` +
      '(secret mount, environment or the 0600 .env of the install), then start again.'
    const loop = 'A supervisor that restarts this process will keep refusing until the URL is set; that loop is expected.'
    super(
      file !== undefined
        ? `${entry}: this build is PostgreSQL-only, and ${PG_URL_KEY} is not set. The store holds a SQLite install ` +
          `(${file.path}, ${file.sizeBytes === undefined ? 'size unreadable' : `${file.sizeBytes} bytes`}` +
          `${file.mtimeIso === undefined ? '' : `, modified ${file.mtimeIso}`}). Nothing was changed: the file was not opened, ` +
          `renamed or written. ${pointer} To stay on SQLite, stay on the build tagged ${LAST_SQLITE_BUILD_REF}. ${loop}`
        : `${entry}: this build is PostgreSQL-only, and ${PG_URL_KEY} is not set. No database was created. ${pointer} ${loop}`,
    )
    this.name = 'PgOnlyRefusedError'
    this.reason = file !== undefined ? 'sqlite-install' : 'no-url'
  }
}

/**
 * The boot rule of a PostgreSQL-only build, decided BEFORE any database is touched: a PostgreSQL URL resolvable = proceed.
 * No URL = refuse, always. The marker of a PostgreSQL install and the configured-but-unreadable flag refuse with the guard's
 * own wording (assertSqliteEntryAllowed); otherwise the refusal names what the store holds (an unmarked SQLite file, or
 * nothing). The checks are `stat`s: no file is opened, created, renamed or written, so no -wal/-shm appears either.
 */
export function assertPgOnlyEntry(entry: string): void {
  if (resolvePgUrl() !== undefined) return
  assertSqliteEntryAllowed(entry)
  throw new PgOnlyRefusedError(entry, sqliteInstallFileFacts(STORE_DIR))
}

/**
 * The same rule for the operator CLIs and scripts (agent-tokens, dashboard-user, regen-skills, ...), with
 * ONE exemption: a store the caller named itself (`MARVEEN_STORE_DIR` set to a directory that is NOT the install's store, by
 * device and inode) is a throw-away or isolated store. The exemption opens no database: with no URL the CLI then stops
 * with its own no-database error. The install's own store is never exempt, whether the variable is unset or points at it.
 */
export function assertPgOnlyCliEntry(entry: string): void {
  if (!namesOwnStore()) assertPgOnlyEntry(entry)
}

/**
 * `MARVEEN_STORE_DIR` names a store of the caller's own: set, and NOT the install's store. Compared by realpath, so setting the
 * variable to `<install>/store` (or a symlink to it) is no way round the rule: it is the install's store whatever it is called.
 * A path that cannot be resolved (it does not exist yet) is compared as given, made absolute.
 */
function namesOwnStore(): boolean {
  const named = process.env['MARVEEN_STORE_DIR']
  if (named === undefined || named === '') return false
  const installStore = join(PROJECT_ROOT, 'store')
  // Same directory = same device and inode. A path comparison is not enough: on a case-insensitive file system
  // (the default on macOS) realpathSync keeps the spelling it was given, so `<install>/STORE` and `<install>/store` differ as
  // strings and are one directory. dev+ino does not care how the path is spelled, linked or cased.
  try {
    const a = statSync(named)
    const b = statSync(installStore)
    return !(a.dev === b.dev && a.ino === b.ino)
  } catch {
    // one of them does not exist (yet): a store that is not there cannot be the install's existing store; compare the native
    // real paths as the best remaining evidence
    const real = (p: string): string => {
      try { return realpathSync.native(p) } catch { return resolve(p) }
    }
    return real(named) !== real(installStore)
  }
}

/** The exit code a refusal error carries (a deliberate refusal), or `undefined` for any other error (a crash). */
export function refusalExitCode(err: unknown): number | undefined {
  return err instanceof PgOnlyRefusedError || err instanceof SqliteEntryRefusedError || err instanceof PgUnreadableError
    ? err.exitCode
    : undefined
}

/** How long a dashboard or coordinator boot waits for an unreadable layer to come ready, before it exits with 75. */
export const PG_UNREADABLE_RETRY_MS = 30_000

/**
 * The boot entry check with the bounded wait for an UNREADABLE layer (G2d): every attempt is the same three-state check, the
 * wait is short steps with a backoff, and after the budget the PgUnreadableError is rethrown (exit 75). A REFUSAL (absent, 78)
 * is never retried: it is a decision, not a race. The operator CLIs do not use this: they exit 75 at once.
 */
export async function assertPgOnlyEntryWithRetry(
  entry: string,
  opts: { budgetMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const budgetMs = opts.budgetMs ?? PG_UNREADABLE_RETRY_MS
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const start = now()
  let backoffMs = 500
  for (;;) {
    try {
      assertPgOnlyEntry(entry)
      return
    } catch (err) {
      if (!(err instanceof PgUnreadableError)) throw err
      const left = budgetMs - (now() - start)
      if (left <= 0) throw err
      await sleep(Math.min(backoffMs, left))
      backoffMs = Math.min(backoffMs * 2, 4000)
    }
  }
}

function pgInstallMarkerPresent(): boolean {
  return pgInstallMarkerPresentIn(STORE_DIR)
}

/**
 * The store marker (P-E) is present in `storeDir`: the marker file can be stat'ed, or the stat fails for any reason other
 * than "absent" (an unreadable store, a store that is a file). Doubt is PostgreSQL, the same rule as the shell reference
 * (scripts/pg-configured.sh) and the hook side (scripts/hooks/hook_pg_mode.py). Exported so the parity cell calls THIS
 * reader, not a copy of it.
 */
export function pgInstallMarkerPresentIn(storeDir: string): boolean {
  // lstat, not stat: an entry at the marker path counts, a dangling symlink included (the shell reader and the hook side agree)
  try {
    lstatSync(join(storeDir, PG_INSTALL_MARKER))
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}
