#!/usr/bin/env node
/**
 * One-time (re-runnable) migration: read all file-based skills from
 *   ~/.claude/skills/<name>/SKILL.md          (global fleet skills)
 *   <project>/agents/<agentId>/.claude/skills/<name>/SKILL.md  (agent-local)
 *   <project>/.claude/skills/<name>/SKILL.md  (main-agent local)
 * and INSERT OR IGNORE them into the `skills` DB table.
 *
 * Idempotent: uses INSERT OR IGNORE so re-running never overwrites rows that
 * have been hand-edited in the DB.
 *
 * ID scheme (stable, collision-free):
 *   global skills  -> "global/<dirName>"
 *   agent-local    -> "agent/<agentId>/<dirName>"
 *
 * All file-based skills get tenant_id = 'fleet'.
 * Global skills:    is_global = true  (visible across the whole fleet)
 * Agent-local:      is_global = false (per-agent, not fleet-wide)
 *
 * SQLite installs only. On a PostgreSQL install (MARVEEN_PG_URL set) a real run refuses before it opens or imports anything
 * (exit 1): it would insert skills as the tenant `fleet`, visible to the whole fleet, from files an agent session can write,
 * and the skills of a PostgreSQL install are in the database already. `--dry-run` is a filesystem scan and keeps working.
 *
 * Usage:
 *   npx tsx scripts/with-config.ts materialize-skills [--dry-run]
 * (the runner form; run directly, the script works on SQLite only and ends in a config-snapshot error on PostgreSQL)
 */
import './lib/log-to-stderr.js'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { assertPgOnlyCliEntry, refusalExitCode, resolvePgUrl } from '../src/db/pg/url.js'

const dryRun = process.argv.includes('--dry-run')

// The refusal comes before the first import of the database module (on PostgreSQL that import needs the config snapshot and
// would throw a raw error at the operator) and before any connection is made.
// An unreadable URL layer is the exit 75 of the refusal family, never a raw stack: the check is inside the try.
let pgUrl: string | undefined
if (!dryRun) {
  try {
    pgUrl = resolvePgUrl()
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(refusalExitCode(err) ?? 1)
  }
}
if (pgUrl !== undefined) {
  process.stderr.write('materialize-skills: not for a PostgreSQL install: the skills are in the database\n')
  process.exit(1)
}
// PostgreSQL-only build: no URL refuses too, before the database module is imported (a named MARVEEN_STORE_DIR is exempt).
if (!dryRun) {
  try {
    assertPgOnlyCliEntry('materialize-skills')
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(refusalExitCode(err) ?? 1)
  }
}

const { initDatabase, seedSkillIfAbsent, countSkills } = await import('../src/db.js')
const { readGeneratedHeader } = await import('../src/skill-header.js')
const { importSkillCompanionFilesFromDisk } = await import('../src/web/skill-regen.js')
const { AGENTS_BASE_DIR, listAgentNames } = await import('../src/web/agent-config.js')
const { PROJECT_ROOT, MAIN_AGENT_ID } = await import('../src/config.js')

// Initialize DB before any queries (applies migrations if needed).
if (!dryRun) initDatabase()

// ── helpers ──────────────────────────────────────────────────────────────────

function parseFrontmatterField(content: string, field: string): string {
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/)
  if (!fmMatch) return ''
  const fm = fmMatch[1]
  const line = fm.match(new RegExp(`^${field}:\\s*(.+)`, 'im'))
  if (!line) return ''
  let val = line[1].trim()
  if (val.startsWith('"')) { const q = val.match(/^"(.*)"$/); return q ? q[1] : val.replace(/^"|"$/g, '') }
  if (val.startsWith("'")) { const q = val.match(/^'(.*)'$/); return q ? q[1] : val.replace(/^'|'$/g, '') }
  return val
}

interface SkillFile {
  id: string
  name: string
  description: string
  content: string
  tenant_id: 'fleet'
  is_global: boolean
  source: string   // human-readable path, for logging only
}

function collectSkillFiles(skillsDir: string, idPrefix: string, isGlobal: boolean): SkillFile[] {
  if (!existsSync(skillsDir)) return []
  const files: SkillFile[] = []
  let entries: string[] = []
  try { entries = readdirSync(skillsDir) } catch { return [] }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const dirPath = join(skillsDir, entry)
    try { if (!statSync(dirPath).isDirectory()) continue } catch { continue }
    const skillMdPath = join(dirPath, 'SKILL.md')
    if (!existsSync(skillMdPath)) continue
    let content = ''
    try { content = readFileSync(skillMdPath, 'utf-8') } catch { continue }
    // A generated tenant skill copy is a cache of a tenant row, not a fleet skill.
    if (readGeneratedHeader(content)?.tenant) continue
    files.push({
      id: `${idPrefix}/${entry}`,
      name: entry,
      description: parseFrontmatterField(content, 'description'),
      content,
      tenant_id: 'fleet',
      is_global: isGlobal,
      source: skillMdPath,
    })
  }
  return files
}

// ── collect ───────────────────────────────────────────────────────────────────

const skills: SkillFile[] = []

// 1. Global fleet skills: ~/.claude/skills/
const globalSkillsDir = join(homedir(), '.claude', 'skills')
skills.push(...collectSkillFiles(globalSkillsDir, 'global', true))

// 2. Main-agent local skills: <project>/.claude/skills/
const mainAgentSkillsDir = join(PROJECT_ROOT, '.claude', 'skills')
skills.push(...collectSkillFiles(mainAgentSkillsDir, `agent/${MAIN_AGENT_ID}`, false))

// 3. Sub-agent local skills: <project>/agents/<agentId>/.claude/skills/
for (const agentId of listAgentNames()) {
  const agentSkillsDir = join(AGENTS_BASE_DIR, agentId, '.claude', 'skills')
  skills.push(...collectSkillFiles(agentSkillsDir, `agent/${agentId}`, false))
}

console.log(`Found ${skills.length} file-based skill(s).`)

if (dryRun) {
  console.log('[dry-run] Would seed (INSERT OR IGNORE):')
  for (const s of skills) {
    console.log(`  ${s.id}  [${s.is_global ? 'global' : 'agent-local'}]  ${s.source}`)
  }
  process.exit(0)
}

// ── insert ────────────────────────────────────────────────────────────────────

let inserted = 0
let skipped = 0

for (const s of skills) {
  try {
    const seeded = await seedSkillIfAbsent({
      id:          s.id,
      name:        s.name,
      description: s.description,
      content:     s.content,
      tenant_id:   s.tenant_id,
      is_global:   s.is_global,
    }, { kind: 'import', id: null }, { sourceRef: 'materialize-skills' })
    if (seeded) {
      console.log(`  NEW  ${s.id}`)
      inserted++
    } else {
      console.log(`  SKIP ${s.id} (already in DB, not overwritten)`)
      skipped++
    }
  } catch (err) {
    console.error(`  ERR  ${s.id}: ${err}`)
  }
}

console.log(`\nDone: ${inserted} newly inserted, ${skipped} already existed (preserved).`)

// Companion files (scripts/, references/) next to the fleet skills go into skill_files, insert-if-absent.
const companions = await importSkillCompanionFilesFromDisk()
console.log(`Companion files: ${companions.seeded} newly inserted, ${companions.skipped} already in the DB, ${companions.errors} error(s).`)
console.log(`DB now has ${await countSkills()} skill rows.`)
