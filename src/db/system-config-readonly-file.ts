// Read-only access to named system_config rows of a SQLite database FILE, outside the running store. Used by the backup
// script's retention decision, which must not migrate, purge or write. The file must exist; nothing is created.
import Database from 'better-sqlite3'

export function readSystemConfigRowsFromFile(file: string, keys: readonly string[]): Record<string, string> {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const marks = keys.map(() => '?').join(', ')
    const rows = db.prepare(`SELECT key, value FROM system_config WHERE key IN (${marks})`).all(...keys) as { key: string; value: string }[]
    return Object.fromEntries(rows.map((r) => [r.key, r.value]))
  } finally {
    db.close()
  }
}
