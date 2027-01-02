// The async db facade (`dbx`) of the PostgreSQL build.
//
// Every method returns a Promise. `dbx` is a thin delegate over a backend that the boot installs: the PostgreSQL adapter
// (db/pg/dbx.ts), passed in by the caller, so this file never imports the driver. Until a backend is installed every call
// is refused with DbxNotBootedError: this build has no fallback database, so a call before the boot is a bug to see, not a
// database to open.
//
// Rules of the surface:
//  - parameters are positional values (any number of arguments) OR one object for named placeholders,
//  - a backend error propagates unchanged (same Error, same `code`) as a rejection,
//  - the backend is resolved on EVERY call (`dbx` is a live binding): a module that imported `dbx` before a switch talks
//    to the current backend, and a cached reference would keep talking to the previous one,
//  - a transaction body runs on its own connection (on PostgreSQL, a pooled client) and holds the rows it writes until
//    it ends: only db calls in it, no LLM / HTTP / file I/O / sleep.

import { AsyncLocalStorage } from 'node:async_hooks'
import { logger } from '../logger.js'

export interface RunResult {
  changes: number
  lastInsertRowid: number | bigint
}

/** The statement operations a connection and a transaction have in common. */
export interface SqlOps {
  get<T = unknown>(sql: string, ...params: unknown[]): Promise<T | undefined>
  all<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>
  run(sql: string, ...params: unknown[]): Promise<RunResult>
  exec(sql: string): Promise<void>
}

export interface TxOptions {
  /**
   * `deferred` is the default; `immediate` takes the write lock at the start. It applies to the outermost transaction
   * only: a transaction opened inside another one is a savepoint, so its `mode` is ignored.
   */
  mode?: 'deferred' | 'immediate'
}

/** The handle a transaction body receives: the same operations, and `tx` again for a nested (savepoint) scope. */
export interface Tx extends SqlOps {
  tx<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>
}

export interface Dbx extends SqlOps {
  tx<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T>
}

/** A `dbx` call before a backend is installed in this process (the PostgreSQL boot has not run). */
export class DbxNotBootedError extends Error {
  readonly code = 'DBX_NOT_BOOTED'
  constructor() {
    super('dbx: no database backend is booted in this process (the PostgreSQL boot has not run)')
    this.name = 'DbxNotBootedError'
  }
}

// Logged once per process: a caller that forgot the boot fails on every call, the log needs one line, not one per call.
let unbootedLogged = false

function refuseUnbooted<T>(): Promise<T> {
  if (!unbootedLogged) {
    unbootedLogged = true
    logger.error('dbx: a database call before the boot (no backend booted in this process)')
  }
  return Promise.reject(new DbxNotBootedError())
}

/**
 * A synchronous cache reader called before the boot answers null. This notes it once per process (the same flag as the
 * refused async calls), so a caller that reads the cache too early leaves one error line, not a silent empty answer.
 * Once a backend is booted the null of a not-yet-filled cache is normal and nothing is logged.
 */
export function noteUnbootedRead(reader: string): void {
  if (backend !== unbootedDbx || unbootedLogged) return
  unbootedLogged = true
  logger.error({ reader }, 'dbx: a synchronous cache read before the boot (no backend booted in this process)')
}

// The state before a backend is installed, and what `useDbxBackend(null)` goes back to.
const unbootedDbx: Dbx = {
  get: <T = unknown>(): Promise<T | undefined> => refuseUnbooted<T | undefined>(),
  all: <T = unknown>(): Promise<T[]> => refuseUnbooted<T[]>(),
  run: (): Promise<RunResult> => refuseUnbooted<RunResult>(),
  exec: (): Promise<void> => refuseUnbooted<void>(),
  tx: <T>(): Promise<T> => refuseUnbooted<T>(),
}

let backend: Dbx = unbootedDbx
let backendEpoch = 0

/**
 * Point `dbx` at an implementation (the PostgreSQL adapter, passed in by the caller: this file never imports the driver), or
 * back to "not booted" with `null`. The production boot calls it on a PostgreSQL install (`bootPgBackend` in db/pg-boot.ts),
 * the tests through useTestDb. The switch is not safe while a transaction is open, and `resetDbTestState` puts the
 * unbooted state back between tests so a backend never leaks from one test into the next.
 */
export function useDbxBackend(next: Dbx | null): void {
  backend = next ?? unbootedDbx
  backendEpoch++
}

/**
 * A number that grows with every `useDbxBackend` call. The synchronous caches (cache-owner.ts) belong to the epoch they were
 * filled under, so a cache of a previous test's database is never served to the next one.
 */
export function dbxBackendEpoch(): number {
  return backendEpoch
}

// After-commit hooks. A write that must tell someone something only once it is durable (a notice to an agent) registers
// a hook while it runs inside a `dbx.tx` body; the outermost `dbx.tx` runs the hooks after its COMMIT and drops them when
// it rolls back. A hook that throws is logged and does not undo the write it followed: the notice is best effort.
interface CommitScope { hooks: Array<() => Promise<void>> }
const commitScope = new AsyncLocalStorage<CommitScope>()

/**
 * Registers `hook` to run after the outermost `dbx.tx` around the caller commits. Returns false when the caller is not
 * inside a `dbx.tx` body: nothing is registered then, and the caller decides what a missed notice means.
 */
export function afterOutermostCommit(hook: () => Promise<void>): boolean {
  const scope = commitScope.getStore()
  if (!scope) return false
  scope.hooks.push(hook)
  return true
}

async function txWithCommitHooks<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
  // Nested in an enclosing dbx.tx: that transaction's commit runs the hooks, not this one.
  if (commitScope.getStore()) return backend.tx(fn, opts)
  const scope: CommitScope = { hooks: [] }
  const result = await commitScope.run(scope, () => backend.tx(fn, opts))
  for (const hook of scope.hooks) {
    try {
      await hook()
    } catch (err) {
      logger.warn({ err }, 'db: an after-commit hook failed; the committed write stands')
    }
  }
  return result
}

// A thin delegate: the backend is looked up on EVERY call, so a module that imported `dbx` before a switch talks to the
// current backend.
export const dbx: Dbx = {
  get: <T = unknown>(sql: string, ...params: unknown[]) => backend.get<T>(sql, ...params),
  all: <T = unknown>(sql: string, ...params: unknown[]) => backend.all<T>(sql, ...params),
  run: (sql: string, ...params: unknown[]) => backend.run(sql, ...params),
  exec: (sql: string) => backend.exec(sql),
  tx: <T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions) => txWithCommitHooks(fn, opts),
}
