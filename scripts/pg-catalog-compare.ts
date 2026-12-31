// Compares the catalog of two PostgreSQL databases and fails on any difference that is not in the declared rename map.
//
//   CATALOG_COMPARE_A_URL=postgres://... CATALOG_COMPARE_B_URL=postgres://... npx tsx scripts/pg-catalog-compare.ts
//
// Exit codes: 0 same (or only declared renames), 1 a difference or a problem, 2 usage, a bad rename map or a connection
// error, 3 catalog-only run with the catalogs the same: the rows were NOT compared, so it is not a full match.
// The connection strings come from the environment only: they are never printed, never put on a command line, and
// any error text is redacted (see queries.ts). Both databases are read in READ ONLY transactions.
//
// --catalog-only: the catalogs are compared, no row of any table is read (no SELECT on user tables is needed). The
// seed-rows section is reported as skipped and the run is never a full match. Use it before a comparison of a LIVE
// database (seed-rows reads every row into memory).
//
// CATALOG_COMPARE_RENAMES: the rename map file (default scripts/pg-catalog-compare/rename-map.json).
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compareSnapshots, formatReport, type CompareOptions, type CompareReport } from './pg-catalog-compare/compare.js'
import { parseRenameMap } from './pg-catalog-compare/rename-map.js'
import { readDatabase, type ReadingNotes } from './pg-catalog-compare/queries.js'

export const DEFAULT_RENAME_MAP = fileURLToPath(new URL('./pg-catalog-compare/rename-map.json', import.meta.url))

export interface Comparison {
  report: CompareReport
  notesA: ReadingNotes
  notesB: ReadingNotes
  readOnlyA: string
  readOnlyB: string
}

/** A run's options: the comparison options, plus the catalog-only switch (no row of any table is read). */
export interface CompareRun extends CompareOptions {
  catalogOnly?: boolean
}

/** Reads both databases (A first, then B) and compares them. Throws a redacted error when a database cannot be read. */
export async function compareDatabases(urlA: string, urlB: string, run: CompareRun = {}): Promise<Comparison> {
  const { catalogOnly = false, ...opts } = run
  const a = await readDatabase(urlA, { catalogOnly })
  const b = await readDatabase(urlB, { catalogOnly })
  return {
    report: compareSnapshots(a.reading, b.reading, { ...opts, skipped: catalogOnly ? ['seed-rows'] : [] }),
    notesA: a.notes,
    notesB: b.notes,
    readOnlyA: a.transactionReadOnly,
    readOnlyB: b.transactionReadOnly,
  }
}

function notesText(label: string, n: ReadingNotes): string {
  if (n.catalogOnly) return `${label}: catalog-only: no row of any table was read (seed-rows skipped)`
  return `${label}: rule T1, time columns normalized (NULL, 0 or set) in seed-rows: ${n.timeColumnsNormalized.length}; ` +
    `partition children (compared by rule P1 in partitions only): ${n.partitionChildren}; ` +
    `tables read for seed-rows: ${n.seedTables}, rows: ${n.seedRows}`
}

export const USAGE = [
  'usage: CATALOG_COMPARE_A_URL=... CATALOG_COMPARE_B_URL=... npx tsx scripts/pg-catalog-compare.ts [--catalog-only] [--help]',
  '  connection strings come from the environment only (never printed, never on the command line)',
  '  --catalog-only  read the catalogs only: no row of any table is read; seed-rows is SKIPPED and the run is never a full match',
  '  --ignore-sequence-positions  do not compare the sequence POSITIONS (a live database renamed in place differs from a fresh',
  '                  baseline there); the definitions are still compared; every ignored position is listed; never a full match',
  '  privileges of the role that runs it:',
  '    full run:      CONNECT on each database, USAGE on schema public, SELECT on its tables (rows are compared)',
  '    --catalog-only: CONNECT, USAGE on schema public, SELECT on the SEQUENCES of public (their positions are read);',
  '                    NO SELECT on any table',
  '    a missing privilege stops the run with an error (exit 2): a section is never skipped silently',
  '  exit codes: 0 same, 1 a difference or a problem, 2 usage, rename map, connection or privilege error,',
  '              3 the catalogs the same, but rows NOT compared (catalog-only) or sequence positions NOT compared (switch): not a full match',
].join('\n')

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE)
    return 0
  }
  // An unknown switch must not start a run: a typo such as --catalog_only would otherwise compare the rows too.
  const known = ['--catalog-only', '--ignore-sequence-positions']
  const unknown = args.filter((a) => !known.includes(a))
  if (unknown.length > 0) {
    // the argument itself is not echoed: a mistyped connection string on the command line would be printed with its password
    console.error(`unknown argument (${unknown.length} not recognised; no run started; see --help)`)
    return 2
  }
  const urlA = process.env.CATALOG_COMPARE_A_URL
  const urlB = process.env.CATALOG_COMPARE_B_URL
  if (!urlA || !urlB) {
    console.error(USAGE)
    return 2
  }
  const catalogOnly = args.includes('--catalog-only')
  const ignoreSequencePositions = args.includes('--ignore-sequence-positions')
  const mapPath = process.env.CATALOG_COMPARE_RENAMES || DEFAULT_RENAME_MAP
  let declared
  try {
    declared = parseRenameMap(JSON.parse(readFileSync(mapPath, 'utf-8')))
  } catch (err) {
    console.error(`rename map ${mapPath}: ${(err as Error).message}`)
    return 2
  }
  try {
    const c = await compareDatabases(urlA, urlB, { renames: declared.renames, replacements: declared.replacements, removed: declared.removed, catalogOnly, ignoreSequencePositions })
    console.log(formatReport(c.report))
    console.log(notesText('A', c.notesA))
    console.log(notesText('B', c.notesB))
    console.log(`read-only transactions: A=${c.readOnlyA} B=${c.readOnlyB}`)
    if (!c.report.ok) return 1
    return c.report.skipped.length > 0 || c.report.positionsNotCompared.length > 0 ? 3 : 0
  } catch (err) {
    const message = (err as Error).message
    console.error(message)
    if (/permission denied for sequence/.test(message)) {
      console.error('hint: the role needs SELECT on the sequences of public (sequence positions are read); see --help')
    }
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code })
}
