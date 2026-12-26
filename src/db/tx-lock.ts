// The in-process async lock and the transaction helpers of the db facade (`dbx`). This file holds no lock on a database
// connection.
//
// What is here:
//   - AsyncLock, a FIFO mutex. Used by the savepoints opened under one transaction scope (the `children` lock of
//     db/pg/dbx.ts, so parallel branches of one body queue), by agent-tokens (one issue at a time per name) and by
//     web/keyed-serializer.ts.
//   - the handle rule (insideOpenChildOf, PARENT_HANDLE_MESSAGE, used by db/pg/dbx.ts) and the open-transaction warning
//     (DB_TX_WARN_MS through txWarnMs, originOf, captureOrigin).
//
// The transaction scope (which transaction the caller runs in, and whether it is still open) is kept by db/pg/dbx.ts.
// Nothing in this file reads it.
//
// What is NOT here: a lock on the connection. On PostgreSQL every transaction runs on a client of its own, taken from
// the pool (db/pg/dbx.ts: pool.connect()). Two transactions run side by side, and a statement outside a transaction does
// not wait for an open one. Two writers are serialised by the database: a row lock, a transaction-scoped advisory lock
// (dialect.ts advisoryLockKeyed) or one guarded statement (`UPDATE ... WHERE`). No in-process lock covers another process.

/** A FIFO mutex. `acquire()` resolves with a release function (idempotent). */
export class AsyncLock {
  private held = false
  private readonly queue: Array<() => void> = []

  /** True while somebody holds the lock (a handed-over lock stays busy). */
  get busy(): boolean {
    return this.held
  }

  acquire(): Promise<() => void> {
    if (!this.held) {
      this.held = true
      return Promise.resolve(this.makeRelease())
    }
    return new Promise<() => void>((resolve) => {
      this.queue.push(() => resolve(this.makeRelease()))
    })
  }

  private makeRelease(): () => void {
    let done = false
    return () => {
      if (done) return
      done = true
      const next = this.queue.shift()
      // Hand over without ever marking the lock free: a caller arriving between the release and the next
      // holder's turn must queue behind it, not slip in.
      if (next) next()
      else this.held = false
    }
  }
}

/** Thrown when the handle of an enclosing transaction is used inside the body of one of its savepoints (db/pg/dbx.ts). */
export const PARENT_HANDLE_MESSAGE = 'dbx: use the savepoint handle inside a savepoint body, not the handle of the enclosing transaction'

/**
 * Is `current` (the scope the caller is running in) an OPEN savepoint body somewhere below `scope`? A call on the handle of
 * `scope` made from there is the P31 hazard: its statement would land inside the savepoint (and be undone with it), and a
 * nested `tx` on it would wait for the lock the running savepoint holds, for ever. A call made from `scope`'s own body (a
 * sibling that queues for the lock, a statement of the parent) and a late call after the savepoint ended are not.
 */
export function insideOpenChildOf<S extends { active: boolean; parent?: S }>(scope: S, current: S | undefined): boolean {
  for (let s = current; s && s !== scope; s = s.parent) {
    if (s.parent === scope) return s.active
  }
  return false
}

const DEFAULT_TX_WARN_MS = 2000

/** `DB_TX_WARN_MS` (default 2000): a transaction open longer than this is logged with where it started. 0 turns it off. */
export function txWarnMs(): number {
  const raw = process.env.DB_TX_WARN_MS
  if (raw === undefined || raw === '') return DEFAULT_TX_WARN_MS
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_TX_WARN_MS
}

/** The first frame outside the db layer (the facade, the lock, the context carrier and the PostgreSQL adapter) and node internals: the caller. */
export function originOf(stack: string | undefined): string {
  const lines = (stack ?? '').split('\n').slice(1)
  const outside = lines.find((l) => !/db[\\/](facade|tx-lock|context)\.|[\\/]db[\\/]pg[\\/]/.test(l) && !/node:internal/.test(l))
  return (outside ?? lines[0] ?? 'unknown').trim()
}

/** The first stack line outside the facade: where the transaction was opened. */
export function captureOrigin(): string {
  return originOf(new Error().stack)
}

