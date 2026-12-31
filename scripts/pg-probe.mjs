#!/usr/bin/env node
// pg-probe: is this PostgreSQL URL well-formed, reachable, and ready for this install? Used by the installers (pg-installer-step.sh)
// before the first start. The URL is read from the environment variable named by argv[2] (default MARVEEN_PROBE_URL), never
// from a command-line argument, so the password stays out of `ps`.
//
// stdout, one line, machine-readable; the exit code says the same:
//   OK schema | OK no-schema    exit 0   connected, vector and unaccent are installed; the second word says whether the
//                                        database has been migrated (schema_version exists) or is still empty
//   BAD_URL <reason>            exit 2   not a postgres:// or postgresql:// URL with a host and a database name
//   UNREACHABLE <code>          exit 10  the connection failed (code = the driver's error code, e.g. ECONNREFUSED, 28P01)
//   NOT_READY <missing,...>     exit 11  connected, but an extension is missing (docs/pg-provisioning.md, step 3)
//
// Nothing here prints the URL, the password or the driver's message (a message can carry the connection string). Only the
// error code and the names of missing extensions are printed. The probe only reads: no DDL, no write.
import pg from 'pg'

const envName = process.argv[2] || 'MARVEEN_PROBE_URL'
const raw = (process.env[envName] || '').trim()

function finish(line, code) {
  process.stdout.write(`${line}\n`)
  process.exit(code)
}

let parsed
try {
  parsed = new URL(raw)
} catch {
  finish('BAD_URL not-a-url', 2)
}
if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') finish('BAD_URL scheme', 2)
if (!parsed.hostname) finish('BAD_URL host', 2)
if (parsed.pathname.replace(/^\//, '') === '') finish('BAD_URL database', 2)

const client = new pg.Client({ connectionString: raw, connectionTimeoutMillis: 5000 })
// a connection error after connect must not become an unhandled event with the message in a stack trace
client.on('error', () => {})
try {
  await client.connect()
} catch (err) {
  finish(`UNREACHABLE ${(err && err.code) || 'error'}`, 10)
}
try {
  const res = await client.query("SELECT extname FROM pg_extension WHERE extname IN ('vector', 'unaccent')")
  const have = new Set(res.rows.map((r) => r.extname))
  const missing = ['vector', 'unaccent'].filter((e) => !have.has(e))
  // Is there a schema yet? schema_version is the table the baseline migration creates (src/migrations-pg/0001_baseline.sql);
  // to_regclass needs no privilege on the table. Without it nothing has migrated, so the first boot needs the owner URL.
  const schema = await client.query("SELECT to_regclass('public.schema_version') IS NOT NULL AS present")
  const hasSchema = schema.rows[0]?.present === true
  await client.end()
  if (missing.length > 0) finish(`NOT_READY ${missing.join(',')}`, 11)
  finish(hasSchema ? 'OK schema' : 'OK no-schema', 0)
} catch (err) {
  try { await client.end() } catch { /* already down */ }
  finish(`UNREACHABLE ${(err && err.code) || 'error'}`, 10)
}
