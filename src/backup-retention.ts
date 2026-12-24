// The retention count of scripts/backup.sh when BACKUP_KEEP is not set in its shell environment: the stored value, then the
// .env value, then 30. A pure decision (no I/O), so the layers and the refusals are unit-tested without a database.
//
// A layer that holds a value which is not a positive whole number (at most 9 digits, no leading zero) refuses: the decision
// does NOT fall through to the next layer or to 30, because a wrong count can prune archives the operator meant to keep.
// Nothing before the one-time settings purge counts: an old stored row would still be honoured there.

import Database from 'better-sqlite3'

export const BACKUP_KEEP_DEFAULT = 30
const VALID_COUNT = /^[1-9][0-9]{0,8}$/

/** The named rows of system_config in a SQLite database file, read-only (no migration, no purge, no write). */
export function readStoredRetentionRows(file: string, keys: readonly string[]): Record<string, string> {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const marks = keys.map(() => '?').join(', ')
    const rows = db.prepare(`SELECT key, value FROM system_config WHERE key IN (${marks})`).all(...keys) as { key: string; value: string }[]
    return Object.fromEntries(rows.map((r) => [r.key, r.value]))
  } finally {
    db.close()
  }
}

export type BackupKeepDecision =
  | { ok: true; keep: number; from: 'stored' | 'env' | 'default' }
  | { ok: false; reason: string }

export interface BackupKeepInput {
  /** The one-time settings purge has run on this database (its marker row exists). */
  markerPresent: boolean
  /** The stored BACKUP_KEEP value, undefined when there is no row. */
  stored: string | undefined
  /** The BACKUP_KEEP value of the .env file, undefined when the file has none. */
  env: string | undefined
}

function fromLayer(raw: string, from: 'stored' | 'env'): BackupKeepDecision {
  if (!VALID_COUNT.test(raw)) {
    return { ok: false, reason: `the ${from === 'stored' ? 'stored' : '.env'} BACKUP_KEEP is not a positive whole number (at most 9 digits): retention is not run` }
  }
  return { ok: true, keep: Number(raw), from }
}

export function decideBackupKeep(input: BackupKeepInput): BackupKeepDecision {
  if (!input.markerPresent) return { ok: false, reason: 'the one-time settings purge has not run on this database yet: retention is not run' }
  if (input.stored !== undefined) return fromLayer(input.stored, 'stored')
  if (input.env !== undefined) return fromLayer(input.env, 'env')
  return { ok: true, keep: BACKUP_KEEP_DEFAULT, from: 'default' }
}
