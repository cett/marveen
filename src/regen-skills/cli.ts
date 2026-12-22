// SQL -> file skill regeneration, the body of scripts/regen-skills.ts (the post-restore step, 716-D).
//
//   npx tsx scripts/regen-skills.ts [--dry-run] [--force] [--check]
//
//   --dry-run   Log what would be written without touching disk. Works even when SKILL_SQL_REGEN=0 (useful for the proof step).
//   --force     Bypass the SKILL_SQL_REGEN kill-switch for a live manual run. The startup hook honours the same switch.
//   --check     Write nothing; list the skills / companion files / tenant copies that are in the DB but missing on disk.
//               Exit 1 if any.
//
// Reads the skills from the `skills` table (fleet and agent-local skills, their companion files, and the tenant skills under
// the tenants' own agents) and writes them back to their canonical file locations. Atomic writes, content-equal files are
// skipped, a file that is not in the database is never touched. It writes FILES, no database row.
//
//   PostgreSQL  bootPgBackend({ migrateUrl: '' }): the serving pool on the application role, no migrate URL, so no DDL from
//               this process and the owner credential is never read here (the same boot as the agent-tokens CLI).
//   SQLite      otherwise: the unchanged initDatabase() chain.
//
// The whole run is inside the system job `regen-skills-cli`. `skills` is row-level-security class "tenant or privileged": a
// run without that context sees the global skills only, none of the tenants' skills. The regen functions open their own
// system context (`skill-regen`) for the write and for the gap checks, but `countSkills()` does not, so without the job a
// restore check would print a count that is too low (1 of 3 in the cell) and a summary that looks like a small database
// while the tenants' skills were never counted. The job is opened before the first read,
// the count is taken inside it, and the info line on stderr (backend, flags, skills seen) separates "ran and saw N" from "ran
// blind". The inner `skill-regen` context nests inside the job (a system context in a system context is not an escalation).
//
// Exit codes are the old script's: 0 ok, 1 gaps / write errors / kill-switch off without --dry-run or --force. The flags are
// read, and the kill-switch decided, BEFORE anything is opened. An unknown flag is ignored, as before.
//
// The script loads the config snapshot before it imports this module (config.ts reads it at import on PostgreSQL). A failure
// is never thrown to the caller: it is printed, and the exit code says what happened.
import { logger } from '../logger.js'
import { SKILL_SQL_REGEN } from '../config.js'
import { assertPgOnlyCliEntry, resolvePgUrl } from '../db/pg/url.js'
import { bootPgBackend, closePgBackend } from '../db/pg-boot.js'
import { initDatabase, countSkills } from '../db.js'
import { systemJob } from '../db/background-jobs.js'
import { regenSkillFilesFromSQL, findSkillFileGapItems, type SkillFileGapItem } from '../web/skill-regen.js'

/** The output of one run. The script passes the process streams; a test passes its own. */
export interface CliIo {
  stdout: (text: string) => void
  stderr: (text: string) => void
}

/** The streams of the real process: what the script passes. */
export const processIo: CliIo = {
  stdout: (text) => { process.stdout.write(text) },
  stderr: (text) => { process.stderr.write(text) },
}

/** A command that ends with exit code 1. Thrown inside the run, caught by runRegenSkillsCli. */
class CliExit extends Error {
  readonly code: 1
  constructor() {
    super('regen-skills exit 1')
    this.name = 'CliExit'
    this.code = 1
  }
}

interface Flags {
  dryRun: boolean
  force: boolean
  check: boolean
}

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The tenants whose missing items are named on the owner's terminal: the global skills (`fleet`) and the default tenant. */
const LISTED_TENANTS: ReadonlySet<string> = new Set(['fleet', 'default'])

const GAP_LABELS: Record<SkillFileGapItem['kind'], string> = {
  skill: 'SKILL.md missing',
  companion: 'companion file missing',
  tenant: 'tenant copy missing',
  foreign: 'not generated, the row is not of the home tenant of the agent',
}

/**
 * Lists what the database has and the disk has not, one line per item on stderr; returns how many, ALL of them.
 *
 * One rule on every backend: the ids of the global skills and of the default tenant are printed; the items of any other
 * tenant are only counted ("N item(s) of other tenants (not listed)"), with no id, no agent and no tenant name. On SQLite
 * the listing of global and default-tenant items is unchanged; the items of a non-default tenant, if there are any, were
 * named before and are counted now. On PostgreSQL the run reads across tenants as the system job, and a skill id of one
 * tenant is that tenant's data: the count tells the operator that the run is incomplete, the dashboard (per tenant) tells
 * which skills. The exit code and the total are unchanged. This bounds the GAP LISTS only: the write path's log
 * (`--force`, `--dry-run`) still names every skill, agent and path it writes or would write.
 */
async function reportGaps(io: CliIo): Promise<number> {
  const items = await findSkillFileGapItems()
  let hidden = 0
  // grouped as the old script printed them: every missing SKILL.md, then the companion files, then the tenant copies
  for (const kind of ['skill', 'companion', 'tenant', 'foreign'] as const) {
    for (const item of items.filter((i) => i.kind === kind)) {
      if (LISTED_TENANTS.has(item.tenantId)) io.stderr(`  ${GAP_LABELS[kind]}: ${item.label}\n`)
      else hidden++
    }
  }
  if (hidden > 0) io.stderr(`  ${hidden} item(s) of other tenants (not listed)\n`)
  // A 'foreign' row is reported, not counted as missing: a run of the regen is not expected to produce its file.
  return items.filter((i) => i.kind !== 'foreign').length
}

async function command(f: Flags, io: CliIo, backend: 'sqlite' | 'pg'): Promise<void> {
  // The rows this run can see, counted inside the job: a count only, no id and no name.
  const totalRows = await countSkills()
  logger.info({ backend, dryRun: f.dryRun, force: f.force, check: f.check, skillsSeen: totalRows }, 'regen-skills: run')

  if (f.check) {
    const n = await reportGaps(io)
    io.stdout(
      n === 0
        ? 'All skills, companion files and tenant copies in the DB are present on disk.\n'
        : `\n${n} item(s) in the DB are missing on disk. Run without --check (add --force if SKILL_SQL_REGEN=0).\n`,
    )
    if (n !== 0) throw new CliExit()
    return
  }

  io.stdout(`SQL skills table: ${totalRows} row(s) total.\n`)
  io.stdout(f.dryRun ? '[dry-run] Simulating regen...\n' : `Running regen (force=${f.force}, kill-switch=${SKILL_SQL_REGEN})...\n`)

  const result = await regenSkillFilesFromSQL(f.dryRun, f.force || SKILL_SQL_REGEN)

  io.stdout(`\nResult: enabled=${result.enabled}, written=${result.written}, skipped=${result.skipped}, errors=${result.errors}\n`)

  if (result.errors > 0) {
    io.stderr('Some skills failed to write -- check logs above.\n')
    throw new CliExit()
  }

  if (!f.dryRun && result.enabled) {
    const missing = await reportGaps(io)
    if (missing > 0) {
      io.stderr(`\nWARN: ${missing} item(s) in the DB still have no file on disk (see above).\n`)
      throw new CliExit()
    }
    io.stdout('\nAll skills, companion files and tenant copies verified present on disk.\n')
    io.stdout('Restart the running agents so their sessions load the regenerated skills (see the operations guide, "After a restore").\n')
  }
}

/**
 * One run of the CLI on the database of this process. Returns the exit code: 0 ok, 1 failed (the error is printed, the pool is
 * ended). Never throws.
 */
export async function runRegenSkillsCli(argv: string[], io: CliIo = processIo): Promise<0 | 1> {
  const flags: Flags = { dryRun: argv.includes('--dry-run'), force: argv.includes('--force'), check: argv.includes('--check') }

  // The kill-switch is decided before anything is opened: a refused run boots no backend.
  if (!flags.check && !flags.dryRun && !flags.force && !SKILL_SQL_REGEN) {
    io.stderr('SKILL_SQL_REGEN kill-switch is off (SKILL_SQL_REGEN=0). Pass --dry-run for a preview, or --force for a live manual run.\n')
    return 1
  }

  try {
    const backend = resolvePgUrl() === undefined ? 'sqlite' : 'pg'
    try {
      if (backend === 'pg') await bootPgBackend({ migrateUrl: '' })
      else {
        // PostgreSQL-only build: no URL refuses, except in a store the caller named itself (MARVEEN_STORE_DIR, a throw-away store)
        assertPgOnlyCliEntry('regen-skills')
        initDatabase()
      }
      await systemJob('regen-skills-cli', () => command(flags, io, backend))()
      return 0
    } finally {
      await closePgBackend()
    }
  } catch (err) {
    if (err instanceof CliExit) return err.code
    io.stderr(`Error: ${errMessage(err)}\n`)
    return 1
  }
}
