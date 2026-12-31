// Compares the catalog of two PostgreSQL databases and fails on any difference that is not in the declared rename map.
//
//   CATALOG_COMPARE_A_URL=postgres://... CATALOG_COMPARE_B_URL=postgres://... npx tsx scripts/pg-catalog-compare.ts
//
// Exit codes: 0 same (or only declared renames), 1 a difference or a problem, 2 usage, a bad rename map or a connection
// error. The connection strings come from the environment only: they are never printed, never put on a command line, and
// any error text is redacted (see queries.ts). Both databases are read in READ ONLY transactions.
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

/** Reads both databases (A first, then B) and compares them. Throws a redacted error when a database cannot be read. */
export async function compareDatabases(urlA: string, urlB: string, opts: CompareOptions = {}): Promise<Comparison> {
  const a = await readDatabase(urlA)
  const b = await readDatabase(urlB)
  return {
    report: compareSnapshots(a.reading, b.reading, opts),
    notesA: a.notes,
    notesB: b.notes,
    readOnlyA: a.transactionReadOnly,
    readOnlyB: b.transactionReadOnly,
  }
}

function notesText(label: string, n: ReadingNotes): string {
  return `${label}: rule T1, time columns normalized (NULL, 0 or set) in seed-rows: ${n.timeColumnsNormalized.length}; ` +
    `partition children (compared by rule P1 in partitions only): ${n.partitionChildren}; ` +
    `tables read for seed-rows: ${n.seedTables}, rows: ${n.seedRows}`
}

async function main(): Promise<number> {
  const urlA = process.env.CATALOG_COMPARE_A_URL
  const urlB = process.env.CATALOG_COMPARE_B_URL
  if (!urlA || !urlB) {
    console.error('usage: set CATALOG_COMPARE_A_URL and CATALOG_COMPARE_B_URL (connection strings, never printed)')
    return 2
  }
  const mapPath = process.env.CATALOG_COMPARE_RENAMES || DEFAULT_RENAME_MAP
  let declared
  try {
    declared = parseRenameMap(JSON.parse(readFileSync(mapPath, 'utf-8')))
  } catch (err) {
    console.error(`rename map ${mapPath}: ${(err as Error).message}`)
    return 2
  }
  try {
    const c = await compareDatabases(urlA, urlB, { renames: declared.renames, replacements: declared.replacements })
    console.log(formatReport(c.report))
    console.log(notesText('A', c.notesA))
    console.log(notesText('B', c.notesB))
    console.log(`read-only transactions: A=${c.readOnlyA} B=${c.readOnlyB}`)
    return c.report.ok ? 0 : 1
  } catch (err) {
    console.error((err as Error).message)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code })
}
