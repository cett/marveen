// Reads the system_config overrides from PostgreSQL for the config snapshot (phase 3, step 6c-3). It runs in the bootstrap
// (src/index.ts), before config.ts evaluates, so it imports nothing from config.ts or the db layer: only the driver.
//
// One short-lived client (not the pool), with a connect timeout; the client ends on success and on error. Only SQLSTATE 42P01
// (relation does not exist: a fresh database whose baseline has not run yet; the migrations run after config evaluates) is
// an empty snapshot. Every other failure throws, and the message names no URL and no password. The match is on the error
// code, never on the message text.
//
// The read runs in one transaction in a privileged context (SNAPSHOT_CONTEXT_SQL, then SYSTEM_CONFIG_QUERY). system_config is
// FORCE row-level security and privileged-only: with no context the app role sees no row, and every stored setting is
// silently ignored. The context is set with set_config(..., true), so it is transaction-local and lasts for this one read.
import pg from 'pg'

export const SYSTEM_CONFIG_QUERY = 'SELECT key, value FROM system_config'

// app.privileged() is app.role IN ('system', 'admin'): the snapshot is the system's own read, not a user's.
export const SNAPSHOT_CONTEXT_SQL =
  "SELECT set_config('app.role', 'system', true), set_config('app.job', 'config-snapshot', true)"

const UNDEFINED_TABLE = '42P01'

function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

// What the error says, without any driver text: a SQLSTATE (five characters, from the server), a Node error code for a
// transport failure (ECONNREFUSED, ENOTFOUND, ...), or nothing.
function reasonOf(err: unknown): string {
  const code = codeOf(err)
  if (code === undefined) return 'no error code'
  // SQLSTATE: a digit-led class, or the internal class XX; a five-letter Node code (EPERM, EBUSY, EPIPE) is not one
  return /^(?:[0-9][0-9A-Z]{4}|XX[0-9A-Z]{3})$/.test(code) ? `SQLSTATE ${code}` : `error code ${code}`
}

/**
 * The system_config rows of the database at `url` as a key -> value map. `{}` only for SQLSTATE 42P01 (a database without the
 * table yet); any other error throws with a message that carries the SQLSTATE and nothing else from the driver.
 */
export async function loadSystemConfigSnapshot(url: string, connectTimeoutMs = 5000): Promise<Record<string, string>> {
  // Built INSIDE the try: the constructor parses the URL and reads the files it names (sslrootcert, sslcert, sslkey), so a
  // missing file or a malformed URL throws here, and that raw message carries the path or the URL. Out here it would escape the
  // fixed message below and reach the caller (the with-config runner) as it is.
  let client: pg.Client | undefined
  let connected = false
  try {
    client = new pg.Client({ connectionString: url, connectionTimeoutMillis: connectTimeoutMs })
    // The server may close the connection while the read is in flight (a restart, a terminated backend). The waiting query
    // rejects with that error, which the catch below reports; this listener only keeps the same error from being an
    // unhandled event, which would crash the process during boot.
    client.on('error', () => { /* reported through the rejected query, see above */ })
    await client.connect()
    connected = true
    await client.query('BEGIN')
    await client.query(SNAPSHOT_CONTEXT_SQL)
    const res = await client.query(SYSTEM_CONFIG_QUERY)
    await client.query('COMMIT')
    const out: Record<string, string> = {}
    for (const row of res.rows as { key: string; value: string }[]) out[row.key] = row.value
    return out
  } catch (err) {
    // an open transaction (a failed read inside BEGIN) is rolled back; a client that never connected has none to roll back
    if (connected && client) await client.query('ROLLBACK').catch(() => { /* already aborted or closed */ })
    if (codeOf(err) === UNDEFINED_TABLE) return {}
    throw new Error(`system_config snapshot could not be read (${reasonOf(err)})`)
  } finally {
    await client?.end().catch(() => { /* never created, never connected, or already closed */ })
  }
}
