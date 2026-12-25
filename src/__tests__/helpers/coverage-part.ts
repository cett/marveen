// The coverage of a push is measured over runs on separate runners: the two shards of the default suite (job `vitest` of
// ci.yml). Each of them writes a blob report, and the job `coverage` merges the two and enforces the thresholds of
// vitest.config.ts on the union, so no test runs twice.
//
// MARVEEN_COVERAGE_PART names the part a run is. It is set by ci.yml only. Without it nothing changes: `npm run coverage`
// measures the whole suite in one run and enforces the thresholds itself.

/** The files that are measured. The same in every part: the merged report is the union of the parts. */
export const COVERAGE_INCLUDE = ['src/**/*.ts']
export const COVERAGE_EXCLUDE = ['src/__tests__/**', 'dist/**']

/** The shards of the default suite: one part, and one blob name, each. */
export const COVERAGE_PARTS = ['default-1', 'default-2'] as const
export type CoveragePart = (typeof COVERAGE_PARTS)[number]

/** Where the parts write their blob report. Not a dot directory: the artifact upload leaves hidden files out. */
export const COVERAGE_BLOB_DIR = 'coverage-blobs'

/** Is this run the part `part`? Unset or empty is no part. An unknown name is an error, not a run without a blob. */
export function isCoveragePart(part: CoveragePart, env: Record<string, string | undefined> = process.env): boolean {
  const value = env.MARVEEN_COVERAGE_PART
  if (!value) return false
  if (!(COVERAGE_PARTS as readonly string[]).includes(value)) {
    throw new Error(`MARVEEN_COVERAGE_PART must be one of ${COVERAGE_PARTS.join(', ')}, got "${value}"`)
  }
  return value === part
}

/** The reporters of a part run: the usual two of a CI run, and the blob the merge job reads. */
export function coveragePartReporters(part: CoveragePart): (string | [string, { outputFile: string }])[] {
  return ['default', 'github-actions', ['blob', { outputFile: `${COVERAGE_BLOB_DIR}/${part}.json` }]]
}
