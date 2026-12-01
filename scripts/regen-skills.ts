#!/usr/bin/env node
/**
 * Manual runner for the SQL -> file skill regeneration (716-D).
 *
 * Reads the skills from the SQL `skills` table (fleet + agent-local skills,
 * their companion files, and tenant skills under the tenants' own agents) and
 * writes them back to their canonical file locations. Safe to run repeatedly
 * -- atomic writes, skips content-equal files, never touches files not in SQL.
 * This is the post-restore step: after the database is restored, the skill
 * files are rebuilt from it. Runs on SQLite and on PostgreSQL.
 *
 * Usage:
 *   npx tsx scripts/regen-skills.ts [--dry-run] [--force] [--check]
 *
 *   --dry-run   Log what would be written without touching disk. Works even
 *               when SKILL_SQL_REGEN=0 (useful for the proof step).
 *   --force     Bypass the SKILL_SQL_REGEN kill-switch for a live manual run.
 *               The startup hook honours the same switch.
 *   --check     Write nothing; list the skills / companion files / tenant
 *               copies that are in the DB but missing on disk. Exit 1 if any.
 *
 * This file is a thin entry: the body (the boot, the system job, the exit code) is src/regen-skills/cli.ts. The config
 * snapshot is loaded first, before the body is imported, because config.ts reads it at import on PostgreSQL. When the script
 * runs through scripts/with-config.ts the runner has loaded it already and this call is a no-op (the load runs once per
 * process).
 */
import './lib/log-to-stderr.js'
import { ensureConfigSnapshot } from '../src/config-bootstrap.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'

// PostgreSQL-only build: with no URL the refusal comes BEFORE the body (and so config.ts) is imported, so nothing is opened.
exitUnlessPgOnlyCliEntryAllowed('regen-skills')
try {
  await ensureConfigSnapshot()
} catch (err) {
  // a failed snapshot load is a failed run: one line on stderr, exit 1, no stack for the operator
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
const { runRegenSkillsCli } = await import('../src/regen-skills/cli.js')
process.exit(await runRegenSkillsCli(process.argv.slice(2)))
