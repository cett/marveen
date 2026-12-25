import { createReadStream, existsSync, readdirSync, mkdirSync, writeFileSync, unlinkSync, rmSync, statSync, lstatSync } from 'node:fs'
import { join, sep, basename } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execSync } from 'node:child_process'
import { logger } from '../../logger.js'
import { AGENTS_BASE_DIR, listAgentNames, readFileOr, agentDir } from '../agent-config.js'
import { MAIN_AGENT_ID, PROJECT_ROOT } from '../../config.js'
import { generateSkillMd } from '../agent-scaffold.js'
import { parseMultipart } from '../multipart.js'
import { readBody, json, parseObjectBody, requireStringFields, requireBooleanFields, RequestBodyTooLargeError } from '../http-helpers.js'
import { recordFleetSkillWriteDenied } from '../token-shadow.js'
import { sanitizeSkillName, shellEscape } from '../sanitize.js'
import { regenSingleSkillFile, removeGeneratedSkillFile, removeGeneratedCompanionFile, resolveSkillPath } from '../skill-regen.js'
import { extractSkillArchive, quarantineStagedSkills, removeStage, type ExtractResult } from '../skill-import-quarantine.js'
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES_PER_SKILL, normalizeSkillRelPath } from '../../skill-files.js'
import { skillActorFromRoute } from '../skill-actor.js'
import type { RouteContext } from './types.js'
import { isGlobalAdmin, requireGlobalSkillWriter } from './global-admin.js'
import { callerMayWriteAgent } from './agent-tenant-scope.js'
import {
  createSkill, getSkill, updateSkill, deleteSkill, deleteGlobalSkill, seedSkillIfAbsent,
  listSkillsForTenant, listAllSkills, listLiveSkills,
  grantSkillAccess, revokeSkillAccess, listSkillAccess, listSkillIdsGrantedTo,
  listSkillFiles, getSkillFile, putSkillFile, deleteSkillFile, countSkillFiles,
  listSkillRevisions, revokeSkill, MAX_REVOKE_REASON_CHARS, type CreateSkillResult,
  listPendingRevisions, decideSkillRevision, getRevisionDetail, listLiveSkillFiles,
} from '../../db.js'
import { frontmatterBlock } from '../skill-frontmatter-name.js'
import { answerSkillContentRefused } from '../skill-content-response.js'
import { resolveNewSkillRowTenant, skillRowExistsAnywhere } from '../../db/skill-home.js'
import { isSkillIdTakenError, SHARED_AGENT_SKILL_HINT, SKILL_ID_TAKEN_HINT, SKILL_UNASSIGN_KEPT_HINT } from '../skill-write-refusal.js'

function parseFrontmatterField(content: string, field: string): string {
  const fmBlock = frontmatterBlock(content)
  if (!fmBlock) return ''
  const fm = fmBlock.block
  const line = fm.match(new RegExp(`^${field}:\\s*(.+)`, 'im'))
  if (!line) return ''
  let val = line[1].trim()
  if (val.startsWith('"')) {
    const q = val.match(/^"(.*)"/)
    return q ? q[1].trim() : val.replace(/^"|"$/g, '').trim()
  }
  if (val.startsWith("'")) {
    const q = val.match(/^'(.*)'/)
    return q ? q[1].trim() : val.replace(/^'|'$/g, '').trim()
  }
  return val
}

/** Directory name, agent and scope of a file-backed skill id, or null when the id is not one (or is path-unsafe). */
function fileBackedSkillSpec(id: string): { name: string; isGlobal: boolean } | null {
  const parts = id.split('/')
  const okName = (n: string) => n !== '' && sanitizeSkillName(n) === n
  if (parts.length === 2 && parts[0] === 'global' && okName(parts[1])) return { name: parts[1], isGlobal: true }
  if (parts.length === 3 && parts[0] === 'agent' && okName(parts[2]) && (parts[1] === MAIN_AGENT_ID || listAgentNames().includes(parts[1]))) {
    return { name: parts[2], isGlobal: false }
  }
  return null
}

/** Is the canonical SKILL.md of this skill id on disk? null when the id has no single canonical file (see resolveSkillPath). */
export function skillFilePresent(id: string): boolean | null {
  const p = resolveSkillPath(id)
  if (p === null) return null
  try { return statSync(p).isFile() } catch { return false }
}

function parseSkillDescription(content: string): string {
  return parseFrontmatterField(content, 'description')
}

function parseSkillKeywords(content: string): string[] {
  const raw = parseFrontmatterField(content, 'keywords')
  if (!raw) return []
  return raw.split(',').map(k => k.trim()).filter(Boolean)
}

/** What happened to the generated files of one skill of a revoke (see summarizeRevokeFiles). */
type RevokeFilesOutcome = 'removed' | 'none' | 'quarantined' | 'error'

/**
 * The one `files` answer of a revoke that touched several skills (the global one and its cascaded copies). The worst
 * outcome wins: `error` if any regeneration failed, else `quarantined` if any file was moved aside, else `removed` if at
 * least one file was taken away, else `none`. A failure is not hidden behind a quarantine: the caller must look at it.
 */
export function summarizeRevokeFiles(outcomes: readonly RevokeFilesOutcome[]): RevokeFilesOutcome {
  if (outcomes.includes('error')) return 'error'
  if (outcomes.includes('quarantined')) return 'quarantined'
  if (outcomes.includes('removed')) return 'removed'
  return 'none'
}

// Skills are stored in SQL and mirrored to disk for the Claude Code loader --
// derive per-agent coverage for a skill name from the `agent/<agentId>/<name>`
// id scheme instead of statting each agent's on-disk skills directory.
async function getSkillAgents(skillDirName: string): Promise<string[]> {
  const agents: string[] = []
  for (const row of await listLiveSkills()) {
    const parts = row.id.split('/')
    if (parts.length === 3 && parts[0] === 'agent' && parts[2] === skillDirName) {
      agents.push(parts[1])
    }
  }
  return agents
}

export async function tryHandleSkills(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx
  // Who is writing, for the skill_revisions trail: what the credential proves, never a claimed name.
  const actor = skillActorFromRoute(ctx)

  if (path === '/api/skills' && method === 'GET') {
    type SkillEntry = {
      name: string
      label: string
      description: string
      agents: string[]
      keywords: string[]
      path: string
      mtime: number
      source: 'user' | 'plugin'
      pluginPackage?: string
    }
    const skills: SkillEntry[] = []

    const USER_SKILLS_DIR = join(homedir(), '.claude', 'skills')
    if (existsSync(USER_SKILLS_DIR)) {
      const SKIP_DIRS = new Set(['skills', 'temp_skills', 'tmp_skills', '.skill-index.md'])
      const dirs = readdirSync(USER_SKILLS_DIR).filter(f => {
        if (SKIP_DIRS.has(f)) return false
        if (f.startsWith('.')) return false
        try { return statSync(join(USER_SKILLS_DIR, f)).isDirectory() } catch { return false }
      })
      // Global user skills are available to every agent via shared HOME --
      // no per-agent copy exists. Show all fleet agent names as coverage.
      const allAgents = listAgentNames()
      for (const dir of dirs) {
        const skillMdPath = join(USER_SKILLS_DIR, dir, 'SKILL.md')
        if (!existsSync(skillMdPath)) continue
        const content = readFileOr(skillMdPath, '')
        let mtime = 0
        try { mtime = statSync(skillMdPath).mtimeMs } catch { /* no-op */ }
        skills.push({
          name: dir,
          label: dir,
          description: parseSkillDescription(content),
          keywords: parseSkillKeywords(content),
          agents: allAgents,
          path: join(USER_SKILLS_DIR, dir),
          mtime,
          source: 'user',
        })
      }
    }

    const PLUGINS_CACHE_DIR = join(homedir(), '.claude', 'plugins', 'cache')
    if (existsSync(PLUGINS_CACHE_DIR)) {
      const walkForSkills = (dir: string, depth: number, packagePath: string[]): void => {
        if (depth > 4) return
        let entries: string[] = []
        try { entries = readdirSync(dir) } catch { return }
        if (entries.includes('skills')) {
          const skillsDir = join(dir, 'skills')
          let skillDirs: string[] = []
          try { skillDirs = readdirSync(skillsDir) } catch { /* no-op */ }
          for (const sd of skillDirs) {
            if (sd.startsWith('.')) continue
            const skillDirPath = join(skillsDir, sd)
            try { if (!statSync(skillDirPath).isDirectory()) continue } catch { continue }
            const skillMdPath = join(skillDirPath, 'SKILL.md')
            if (!existsSync(skillMdPath)) continue
            const pluginPackage = packagePath.join('/')
            // Treat segments that look like a version (semver, v-prefix, rc/beta/etc.)
            // as the version, and the segment before them as the plugin id.
            const VERSION_LIKE = /^(?:\d|v\d|(?:rc|beta|alpha|pre|snapshot)(?:[.\-_]|\d|$))/i
            const lastIdx = packagePath.length - 1
            let shortPluginIdx = lastIdx
            if (lastIdx >= 1 && VERSION_LIKE.test(packagePath[lastIdx] || '')) {
              shortPluginIdx = lastIdx - 1
            }
            const shortPlugin = packagePath[shortPluginIdx] || 'plugin'
            const pluginContent = readFileOr(skillMdPath, '')
            let pluginMtime = 0
            try { pluginMtime = statSync(skillMdPath).mtimeMs } catch { /* no-op */ }
            skills.push({
              name: pluginPackage ? `${pluginPackage}:${sd}` : sd,
              label: `${shortPlugin}:${sd}`,
              description: parseSkillDescription(pluginContent),
              keywords: parseSkillKeywords(pluginContent),
              agents: [],
              path: skillDirPath,
              mtime: pluginMtime,
              source: 'plugin',
              pluginPackage,
            })
          }
          return
        }
        for (const entry of entries) {
          if (entry.startsWith('.') || entry === 'skills') continue
          const next = join(dir, entry)
          try {
            if (!statSync(next).isDirectory()) continue
          } catch { continue }
          walkForSkills(next, depth + 1, packagePath.concat(entry))
        }
      }
      walkForSkills(PLUGINS_CACHE_DIR, 0, [])
    }

    skills.sort((a, b) => {
      if (a.source !== b.source) return a.source === 'user' ? -1 : 1
      return (a.label || a.name).localeCompare(b.label || b.name)
    })
    json(res, skills)
    return true
  }

  // Return all local (agent-specific) skills across the whole fleet.
  // Must be matched before /:name so "local" is not treated as a skill name.
  if (path === '/api/skills/local' && method === 'GET') {
    type LocalSkillEntry = {
      name: string
      label: string
      agentId: string
      description: string
      keywords: string[]
      mtime: number
      source: 'agent'
    }
    const result: LocalSkillEntry[] = []
    // Prepend MAIN_AGENT_ID explicitly: listAgentNames() scans AGENTS_BASE_DIR
    // subdirectories, so the main agent (which lives in PROJECT_ROOT, not under
    // agents/<id>/) is never returned by that call.
    const subAgentNames = listAgentNames()
    const allAgentNames = subAgentNames.includes(MAIN_AGENT_ID)
      ? subAgentNames
      : [MAIN_AGENT_ID, ...subAgentNames]
    for (const agentName of allAgentNames) {
      // The main agent's local skills live at PROJECT_ROOT/.claude/skills (not
      // under agents/<id>/, which does not exist). Same pattern as CLAUDE.md path
      // resolution in ensureAutonomySection.
      const skillsDir = agentName === MAIN_AGENT_ID
        ? join(PROJECT_ROOT, '.claude', 'skills')
        : join(agentDir(agentName), '.claude', 'skills')
      if (!existsSync(skillsDir)) continue
      let entries: string[] = []
      try { entries = readdirSync(skillsDir) } catch { continue }
      for (const entry of entries) {
        if (entry.startsWith('.')) continue
        const skillDirPath = join(skillsDir, entry)
        try { if (!statSync(skillDirPath).isDirectory()) continue } catch { continue }
        const skillMdPath = join(skillDirPath, 'SKILL.md')
        if (!existsSync(skillMdPath)) continue
        const content = readFileOr(skillMdPath, '')
        let mtime = 0
        try { mtime = statSync(skillMdPath).mtimeMs } catch { /* no-op */ }
        result.push({
          name: entry,
          label: entry,
          agentId: agentName,
          description: parseSkillDescription(content),
          keywords: parseSkillKeywords(content),
          mtime,
          source: 'agent',
        })
      }
    }
    result.sort((a, b) => a.agentId.localeCompare(b.agentId) || a.name.localeCompare(b.name))
    json(res, result)
    return true
  }

  // Export must be matched before the generic /:name detail route, otherwise
  // the detail handler intercepts GET /api/skills/export as skillName="export".
  if (path === '/api/skills/export' && method === 'GET') {
    const USER_SKILLS_DIR = join(homedir(), '.claude', 'skills')
    if (!existsSync(USER_SKILLS_DIR)) {
      json(res, { error: 'not_found', hint: 'No user skills directory' }, 404)
      return true
    }
    const tmpZip = join(tmpdir(), `skills-export-${randomUUID()}.zip`)
    try {
      execSync(
        `cd ${shellEscape(USER_SKILLS_DIR)} && zip -r ${shellEscape(tmpZip)} . --include "*/SKILL.md" --include "*/references/*"`,
        { timeout: 15000 }
      )
      const stat = statSync(tmpZip)
      res.setHeader('Content-Type', 'application/zip')
      res.setHeader('Content-Disposition', 'attachment; filename="skills-export.zip"')
      res.setHeader('Content-Length', stat.size)
      const stream = createReadStream(tmpZip)
      stream.on('end', () => { try { unlinkSync(tmpZip) } catch { /* no-op */ } })
      stream.on('error', () => { try { unlinkSync(tmpZip) } catch { /* no-op */ } })
      stream.pipe(res)
    } catch (err) {
      try { unlinkSync(tmpZip) } catch { /* no-op */ }
      logger.error({ err }, 'Skills export failed')
      json(res, { error: 'internal_error', hint: 'Export failed' }, 500)
    }
    return true
  }

  // 'sql' is a reserved segment handled by the SQL-skills block below; exclude it
  // here so GET /api/skills/sql reaches the correct handler instead of 404ing.
  const globalSkillDetailMatch = path.match(/^\/api\/skills\/(?!sql(?:\/|$))([^/]+)$/)
  if (globalSkillDetailMatch && method === 'GET') {
    const skillName = decodeURIComponent(globalSkillDetailMatch[1])

    // When ?agent=<id> is supplied, resolve from that agent's local skills dir.
    const agentParam = ctx.url.searchParams.get('agent')
    if (agentParam) {
      const validAgentIds = new Set([MAIN_AGENT_ID, ...listAgentNames()])
      if (!validAgentIds.has(agentParam)) {
        json(res, { error: 'not_found', hint: 'Skill not found' }, 404)
        return true
      }
      const agentSkillsRoot = agentParam === MAIN_AGENT_ID
        ? join(PROJECT_ROOT, '.claude', 'skills')
        : join(agentDir(agentParam), '.claude', 'skills')
      const skillDir = join(agentSkillsRoot, skillName)
      if (!skillDir.startsWith(agentSkillsRoot + sep)) {
        json(res, { error: 'not_found', hint: 'Skill not found' }, 404)
        return true
      }
      const skillMdPath = join(skillDir, 'SKILL.md')
      if (!existsSync(skillMdPath)) { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
      const content = readFileOr(skillMdPath, '')
      const files: string[] = []
      try { for (const entry of readdirSync(skillDir)) files.push(entry) } catch { /* no-op */ }
      let agentDetailMtime = 0
      try { agentDetailMtime = statSync(skillMdPath).mtimeMs } catch { /* no-op */ }
      json(res, {
        name: skillName,
        description: parseSkillDescription(content),
        keywords: parseSkillKeywords(content),
        content,
        agents: [],
        agentId: agentParam,
        path: skillDir,
        mtime: agentDetailMtime,
        files,
        source: 'agent',
      })
      return true
    }

    if (skillName.includes(':')) {
      const lastColon = skillName.lastIndexOf(':')
      const pluginPath = skillName.slice(0, lastColon)
      const skillBasename = skillName.slice(lastColon + 1)
      const PLUGINS_CACHE_DIR = join(homedir(), '.claude', 'plugins', 'cache')
      const skillDir = join(PLUGINS_CACHE_DIR, ...pluginPath.split('/'), 'skills', skillBasename)
      if (!skillDir.startsWith(PLUGINS_CACHE_DIR + sep)) {
        json(res, { error: 'not_found', hint: 'Skill not found' }, 404)
        return true
      }
      const skillMdPath = join(skillDir, 'SKILL.md')
      if (!existsSync(skillMdPath)) { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
      const content = readFileOr(skillMdPath, '')
      const files: string[] = []
      try { for (const entry of readdirSync(skillDir)) files.push(entry) } catch { /* no-op */ }
      let pluginDetailMtime = 0
      try { pluginDetailMtime = statSync(skillMdPath).mtimeMs } catch { /* no-op */ }
      json(res, {
        name: skillName,
        description: parseSkillDescription(content),
        keywords: parseSkillKeywords(content),
        content,
        agents: [],
        path: skillDir,
        mtime: pluginDetailMtime,
        files,
        source: 'plugin',
        pluginPackage: pluginPath,
      })
      return true
    }

    const GLOBAL_SKILLS_DIR = join(homedir(), '.claude', 'skills')
    const skillDir = join(GLOBAL_SKILLS_DIR, skillName)
    if (!skillDir.startsWith(GLOBAL_SKILLS_DIR + sep)) {
      json(res, { error: 'not_found', hint: 'Skill not found' }, 404)
      return true
    }
    if (!existsSync(skillDir)) { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }

    const skillMdPath = join(skillDir, 'SKILL.md')
    const content = readFileOr(skillMdPath, '')
    const description = parseSkillDescription(content)
    const keywords = parseSkillKeywords(content)
    let userDetailMtime = 0
    try { userDetailMtime = statSync(skillMdPath).mtimeMs } catch { /* no-op */ }

    const files: string[] = []
    try {
      for (const entry of readdirSync(skillDir)) files.push(entry)
    } catch { /* empty */ }

    json(res, {
      name: skillName,
      description,
      keywords,
      content,
      agents: await getSkillAgents(skillName),
      path: skillDir,
      mtime: userDetailMtime,
      files,
      source: 'user',
    })
    return true
  }

  if (path === '/api/skills' && method === 'POST') {
    const body = await readBody(req)
    const createBody = parseObjectBody<{ name: string; description: string }>(res, body)
    if (createBody === null) return true
    if (!requireStringFields(res, createBody, ['name', 'description'])) return true
    const { name: rawSkillName, description } = createBody
    const skillName = sanitizeSkillName(rawSkillName || '')
    if (!skillName) { json(res, { error: 'required', field: 'name', hint: 'Skill name is required' }, 400); return true }
    if (!description) { json(res, { error: 'required', field: 'description', hint: 'Skill description is required' }, 400); return true }

    const GLOBAL_SKILLS_DIR = join(homedir(), '.claude', 'skills')
    const skillDir = join(GLOBAL_SKILLS_DIR, skillName)
    if (!skillDir.startsWith(GLOBAL_SKILLS_DIR + sep)) {
      json(res, { error: 'invalid_value', field: 'name', hint: 'Invalid skill name' }, 400)
      return true
    }
    // a global row is written by a global admin only: refused before the existence check (a non-admin learns nothing about a global
    // name), the expensive step (generateSkillMd) and the write
    if (!requireGlobalSkillWriter(ctx)) return true
    if (existsSync(skillDir)) { json(res, { error: 'conflict', hint: 'Skill already exists' }, 409); return true }

    let skillMd: string
    try {
      skillMd = await generateSkillMd(skillName, description)
    } catch {
      json(res, { error: 'internal_error', hint: 'Failed to generate skill' }, 500)
      return true
    }

    const sqlId = `global/${skillName}`
    let createResult: CreateSkillResult
    try {
      createResult = await createSkill({ id: sqlId, name: skillName, description, content: skillMd, tenant_id: 'fleet', is_global: true }, actor, {}, { gatePrivilege: true })
    } catch (err) {
      // over the text ceiling is a 413 with the limit, not "already exists"
      if (answerSkillContentRefused(err, res)) return true
      json(res, { error: 'conflict', hint: 'Skill already exists' }, 409)
      return true
    }
    if (createResult.outcome === 'pending') {
      json(res, { ok: true, status: 'pending_review', revision: createResult.revision.seq, touches_privilege: createResult.revision.touches_privilege === 1 }, 202)
      return true
    }

    // SQL is the source of truth (Phase 4 of the file->SQL-only migration);
    // no direct file write here, matches the /api/skills/sql POST precedent above.
    await regenSingleSkillFile(sqlId)

    json(res, { ok: true, name: skillName })
    return true
  }

  if (path === '/api/skills/import' && method === 'POST') {
    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''
    const { file } = parseMultipart(body, contentType)
    if (!file) { json(res, { error: 'required', field: 'file', hint: 'No file uploaded' }, 400); return true }
    // the import always writes global rows: refused before the archive is unzipped
    if (!requireGlobalSkillWriter(ctx)) return true

    const skillsDir = join(homedir(), '.claude', 'skills')
    let staged: ExtractResult | null = null
    try {
      // The archive is unzipped OUTSIDE every skills directory and recorded as a pending revision (quarantine): nothing
      // of it is written where an agent loads skills from until a person activates it.
      staged = extractSkillArchive(file.data)
      if (staged.kind === 'invalid') { json(res, { error: 'invalid_value', field: 'file', hint: staged.hint }, 400); return true }
      for (const td of staged.skills) {
        if (existsSync(join(skillsDir, td))) {
          json(res, { error: 'conflict', hint: `Skill already exists: ${td}. Delete it first if you want to overwrite.` }, 409)
          return true
        }
      }
      const outcome = await quarantineStagedSkills(staged, {
        idFor: (dir) => `global/${dir}`, isGlobal: true,
        describe: (dir) => parseFrontmatterField(readFileOr(join(dir, 'SKILL.md'), ''), 'description'),
        // An archive import is traced as an import (source: the skill directory name in the archive), by whoever sent it.
        actor: { kind: 'import', id: actor.id },
      })
      if (outcome.conflict) {
        json(res, { error: 'conflict', hint: `Skill already exists: ${outcome.conflict}. Delete it first if you want to overwrite.` }, 409)
        return true
      }
      if (outcome.quarantined.length === 0 && outcome.refused.length > 0) {
        json(res, { error: 'invalid_value', field: 'file', hint: outcome.refused[0].hint }, 400)
        return true
      }
      const names = outcome.quarantined.map((q) => q.name)
      logger.info({ skills: names }, 'Global skill(s) imported into quarantine')
      // 202, not 200: the skill is NOT saved as a usable skill, it waits for a review.
      json(res, { ok: true, status: 'pending_review', imported: names, skills: outcome.quarantined, refused: outcome.refused }, 202)
      return true
    } catch (err) {
      logger.error({ err }, 'Failed to import global skill')
      json(res, { error: 'internal_error', hint: 'Failed to extract .skill file' }, 500)
      return true
    } finally {
      if (staged && staged.kind === 'ok') removeStage(staged.stage)
    }
  }

  const globalSkillAssignMatch = path.match(/^\/api\/skills\/([^/]+)\/assign$/)
  if (globalSkillAssignMatch && method === 'POST') {
    const skillName = decodeURIComponent(globalSkillAssignMatch[1])
    const GLOBAL_SKILLS_DIR = join(homedir(), '.claude', 'skills')
    const globalSkillDir = join(GLOBAL_SKILLS_DIR, skillName)

    if (!globalSkillDir.startsWith(GLOBAL_SKILLS_DIR + sep)) {
      json(res, { error: 'not_found', hint: 'Skill not found' }, 404)
      return true
    }

    // The exact directory name: a case-insensitive file system would take 'Name' for 'name', and the row ids built from it
    // below would then name no row while the paths hit the real directories.
    if (!existsSync(globalSkillDir) || !readdirSync(GLOBAL_SKILLS_DIR).includes(skillName)) { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
    // A global skill that is not live (revoked) is not a source: copying it would give an agent the withdrawn text again,
    // as a new live skill under another id. Same answer as for a skill that is not there.
    const sourceRow = await getSkill(`global/${skillName}`)
    if (sourceRow && sourceRow.status !== 'live') { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }

    const body = await readBody(req)
    const assignBody = parseObjectBody<{ agents: string[] }>(res, body)
    if (assignBody === null) return true
    const { agents: targetAgents } = assignBody
    // The loop below iterates it: a missing or non-array `agents` threw into a 500.
    if (!Array.isArray(targetAgents)) { json(res, { error: 'required', field: 'agents', hint: 'agents must be an array of agent ids' }, 400); return true }

    const allAgentNames = listAgentNames()

    // Every target is checked before the first write: one agent the caller may not write refuses the whole request.
    for (const agentName of targetAgents) {
      if (allAgentNames.includes(agentName) && !await callerMayWriteAgent(ctx, agentName)) {
        json(res, { error: 'not_found', hint: 'Agent not found' }, 404)
        return true
      }
    }

    // Refused BEFORE the first copy: an agent that serves more than one tenant and has no row of this skill yet gets
    // none, and a copy left on disk without a row would be the half of an assignment nobody can manage. Only when the
    // global skill has a row: without one the assignment is a directory copy and writes no row at all.
    if (sourceRow) {
      for (const agentName of targetAgents) {
        if (!allAgentNames.includes(agentName)) continue
        const localId = `agent/${agentName}/${skillName}`
        if (!await getSkill(localId) && await resolveNewSkillRowTenant(localId) === null) {
          json(res, { error: 'conflict', hint: SHARED_AGENT_SKILL_HINT }, 409)
          return true
        }
      }
    }

    for (const agentName of targetAgents) {
      if (!allAgentNames.includes(agentName)) continue
      const agentSkillsDir = join(AGENTS_BASE_DIR, agentName, '.claude', 'skills')
      mkdirSync(agentSkillsDir, { recursive: true })
      const destDir = join(agentSkillsDir, skillName)
      // SKILL.md is registered as the agent-local row, so the DB, not the copy, is what the agent's skill is generated
      // from. The row is written BEFORE the directory is replaced: a write the database refuses leaves the files as they were.
      const globalRow = await getSkill(`global/${skillName}`)
      const localId = `agent/${agentName}/${skillName}`
      if (globalRow) {
        if (await getSkill(localId)) await updateSkill(localId, { content: globalRow.content, description: globalRow.description }, actor)
        else {
          // null = shared, only when the agent became shared since the check above
          const tenantId = await resolveNewSkillRowTenant(localId)
          if (tenantId === null) { json(res, { error: 'conflict', hint: SHARED_AGENT_SKILL_HINT }, 409); return true }
          try {
            await createSkill({ id: localId, name: skillName, description: globalRow.description, content: globalRow.content, tenant_id: tenantId, is_global: false }, actor)
          } catch (err) {
            if (!isSkillIdTakenError(err)) throw err
            json(res, { error: 'conflict', hint: SKILL_ID_TAKEN_HINT }, 409)
            return true
          }
        }
      }
      // Companion files (scripts/, references/) still travel via this copy until they live in the DB.
      if (existsSync(destDir)) rmSync(destDir, { recursive: true, force: true })
      execSync(`cp -r ${shellEscape(globalSkillDir)} ${shellEscape(destDir)}`, { timeout: 10000 })
      if (globalRow) await regenSingleSkillFile(localId, true)
    }

    let kept = false
    for (const agentName of allAgentNames) {
      if (targetAgents.includes(agentName)) continue
      const agentSkillDir = join(AGENTS_BASE_DIR, agentName, '.claude', 'skills', skillName)
      if (existsSync(agentSkillDir)) {
        // "Not in the list" unassigns only within what the caller may write: the others keep their copy and row.
        if (!await callerMayWriteAgent(ctx, agentName)) continue
        const localId = `agent/${agentName}/${skillName}`
        // As in DELETE /api/agents/:name/skills/:skill: a row the caller may not delete keeps its directory.
        if (!await deleteSkill(localId, actor) && await skillRowExistsAnywhere(localId)) { kept = true; continue }
        rmSync(agentSkillDir, { recursive: true, force: true })
      }
    }
    if (kept) { json(res, { error: 'conflict', hint: SKILL_UNASSIGN_KEPT_HINT }, 409); return true }

    logger.info({ skillName, agents: targetAgents }, 'Skill assignment updated')
    json(res, { ok: true })
    return true
  }

  const globalSkillPutMatch = path.match(/^\/api\/skills\/([^/]+)$/)
  if (globalSkillPutMatch && method === 'PUT') {
    const skillName = decodeURIComponent(globalSkillPutMatch[1])
    if (skillName.includes(':')) {
      json(res, { error: 'forbidden', hint: 'Plugin skills cannot be edited' }, 403)
      return true
    }

    const agentPutParam = ctx.url.searchParams.get('agent')
    if (agentPutParam) {
      const validPutAgentIds = new Set([MAIN_AGENT_ID, ...listAgentNames()])
      if (!validPutAgentIds.has(agentPutParam) || !await callerMayWriteAgent(ctx, agentPutParam)) {
        json(res, { error: 'not_found', hint: 'Skill not found' }, 404)
        return true
      }
      const agentSkillsRoot = agentPutParam === MAIN_AGENT_ID
        ? join(PROJECT_ROOT, '.claude', 'skills')
        : join(agentDir(agentPutParam), '.claude', 'skills')
      const skillDir = join(agentSkillsRoot, skillName)
      if (!skillDir.startsWith(agentSkillsRoot + sep)) {
        json(res, { error: 'invalid_value', field: 'name', hint: 'Invalid skill name' }, 400)
        return true
      }
      if (!existsSync(skillDir)) { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
      const body = await readBody(req)
      const agentPutBody = parseObjectBody<{ content: string }>(res, body)
      if (agentPutBody === null) return true
      const { content } = agentPutBody
      if (typeof content !== 'string') { json(res, { error: 'required', field: 'content', hint: 'content is required' }, 400); return true }
      const agentSqlId = `agent/${agentPutParam}/${skillName}`
      const agentDesc = parseFrontmatterField(content, 'description')
      if (await getSkill(agentSqlId)) {
        const result = await updateSkill(agentSqlId, { content, description: agentDesc }, actor, {}, { gatePrivilege: true })
        if (result.outcome === 'pending') {
          json(res, { ok: true, status: 'pending_review', revision: result.revision.seq, touches_privilege: result.revision.touches_privilege === 1 }, 202)
          return true
        }
        if (result.outcome === 'not_found') { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
      } else {
        const tenantId = await resolveNewSkillRowTenant(agentSqlId)
        if (tenantId === null) { json(res, { error: 'conflict', hint: SHARED_AGENT_SKILL_HINT }, 409); return true }
        let created: CreateSkillResult
        try {
          created = await createSkill({ id: agentSqlId, name: skillName, description: agentDesc, content, tenant_id: tenantId, is_global: false }, actor, {}, { gatePrivilege: true })
        } catch (err) {
          if (!isSkillIdTakenError(err)) throw err
          json(res, { error: 'conflict', hint: SKILL_ID_TAKEN_HINT }, 409)
          return true
        }
        if (created.outcome === 'pending') {
          json(res, { ok: true, status: 'pending_review', revision: created.revision.seq, touches_privilege: created.revision.touches_privilege === 1 }, 202)
          return true
        }
      }
      // DB-first: the row above is the source of truth, the file is generated
      // from it. forceEnabled: this is an explicit user edit of an existing
      // file-backed skill, which always reached disk; the SKILL_SQL_REGEN
      // switch only governs the automatic write-back, not this.
      const agentRegen = await regenSingleSkillFile(agentSqlId, true)
      if (agentRegen.reason === 'write_error' || agentRegen.reason === 'unrecognized_id') {
        logger.error({ skillName, agentId: agentPutParam, reason: agentRegen.reason }, 'Agent-local skill saved to SQL but file generation failed')
        json(res, { error: 'internal_error', hint: 'Saved, but generating the skill file failed' }, 500)
        return true
      }
      logger.info({ skillName, agentId: agentPutParam }, 'Agent-local skill updated via dashboard')
      json(res, { ok: true })
      return true
    }

    const GLOBAL_SKILLS_DIR = join(homedir(), '.claude', 'skills')
    const skillDir = join(GLOBAL_SKILLS_DIR, skillName)
    if (!skillDir.startsWith(GLOBAL_SKILLS_DIR + sep)) {
      json(res, { error: 'invalid_value', field: 'name', hint: 'Invalid skill name' }, 400)
      return true
    }
    if (!existsSync(skillDir)) { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
    const body = await readBody(req)
    const globalPutBody = parseObjectBody<{ content: string }>(res, body)
    if (globalPutBody === null) return true
    const { content } = globalPutBody
    if (typeof content !== 'string') { json(res, { error: 'required', field: 'content', hint: 'content is required' }, 400); return true }
    const globalSqlId = `global/${skillName}`
    const globalDesc = parseFrontmatterField(content, 'description')
    // Both branches (update and create) write a global row: a global admin only, refused before either write.
    if (!requireGlobalSkillWriter(ctx)) return true
    if (await getSkill(globalSqlId)) {
      const result = await updateSkill(globalSqlId, { content, description: globalDesc }, actor, {}, { gatePrivilege: true })
      if (result.outcome === 'pending') {
        json(res, { ok: true, status: 'pending_review', revision: result.revision.seq, touches_privilege: result.revision.touches_privilege === 1 }, 202)
        return true
      }
      if (result.outcome === 'not_found') { json(res, { error: 'not_found', hint: 'Skill not found' }, 404); return true }
    } else {
      const created = await createSkill({ id: globalSqlId, name: skillName, description: globalDesc, content, tenant_id: 'fleet', is_global: true }, actor, {}, { gatePrivilege: true })
      if (created.outcome === 'pending') {
        json(res, { ok: true, status: 'pending_review', revision: created.revision.seq, touches_privilege: created.revision.touches_privilege === 1 }, 202)
        return true
      }
    }
    // DB-first (see the agent-local branch above): generate the file from the row.
    const globalRegen = await regenSingleSkillFile(globalSqlId, true)
    if (globalRegen.reason === 'write_error' || globalRegen.reason === 'unrecognized_id') {
      logger.error({ skillName, reason: globalRegen.reason }, 'Skill saved to SQL but file generation failed')
      json(res, { error: 'internal_error', hint: 'Saved, but generating the skill file failed' }, 500)
      return true
    }
    logger.info({ skillName }, 'Skill updated via dashboard')
    json(res, { ok: true })
    return true
  }

  // --- SQL-backed B2B skills (716) ------------------------------------------
  // Auth: admin sees everything; tenant session sees own + granted skills.
  // Endpoints: /api/skills/sql[/:id[/access[/:tenantId]]]

  const isAdmin = ctx.role === 'admin'
  const callerTenantId = ctx.tenantId ?? null

  // A fleet_agent token (an agent's own credential) may change only the skills of ITS OWN agent
  // ("agent/<token agent>/<name>", fleet tenant). It may read those plus the fleet-wide global ones.
  // It never writes a global skill, another agent's skill or a tenant-level skill (those are read by
  // other agents' sessions, so a write there would be a way into them): that stays admin work.
  const fleetAgent = ctx.role === 'fleet_agent'
  const isOwnAgentSkill = (skillId: string): boolean =>
    fleetAgent && !!ctx.tokenAgentId && skillId.startsWith(`agent/${ctx.tokenAgentId}/`) && fileBackedSkillSpec(skillId) !== null
  const fleetReadable = (skillId: string, skillTenant: string): boolean =>
    fleetAgent && skillTenant === 'fleet' && (skillId.startsWith('global/') || isOwnAgentSkill(skillId))
  // Another agent's own row. It is owned by that agent's home tenant, so the tenant match alone would show it to every
  // agent token of the tenant (in 'default': the fleet). An agent token reads it through an explicit grant only.
  const otherAgentRow = (skillId: string): boolean => fleetAgent && skillId.startsWith('agent/') && !isOwnAgentSkill(skillId)
  // Phase T2 shadow counter: a skill write this narrowing refuses is counted (never changes the answer).
  const countFleetSkillDenial = async (skillId: string): Promise<void> => recordFleetSkillWriteDenied(req, ctx.tokenAgentId, method, path, skillId)

  // Skill ids contain '/' ("global/<dir>", "agent/<id>/<dir>"), so clients send
  // them percent-encoded (encodeURIComponent) as ONE path segment; the raw
  // '/' form cannot be matched by the [^/]+ segments below. url.pathname keeps
  // %2F intact, so decoding here is the only decode. A malformed escape
  // ("%", "%zz") is a client error, not a 500.
  const decodeSegment = (raw: string): string | null => {
    try { return decodeURIComponent(raw) } catch { return null }
  }
  const badSegment = () => { json(res, { error: 'invalid_value', field: 'id', hint: 'Malformed percent-encoding in path' }, 400); return true }

  const sqlSkillsBase = path === '/api/skills/sql' || path === '/api/v1/skills/sql'
  const sqlSkillIdMatch = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)$/)
  const sqlFilesBase = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)\/files$/)
  const sqlFilesItem = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)\/files\/([^/]+)$/)
  const sqlRevisionsBase = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)\/revisions$/)
  // The pending-decision queue (quarantine, step 3). A literal path segment, checked before sqlRevisionItem below
  // so a GET of /revisions/pending is never mistaken for a GET of one revision whose id happens to be "pending".
  const sqlRevisionsPending = path === '/api/skills/sql/revisions/pending' || path === '/api/v1/skills/sql/revisions/pending'
  const sqlRevisionDecide = path.match(/^\/api(?:\/v1)?\/skills\/sql\/revisions\/([^/]+)\/decide$/)
  const sqlRevisionItem = path.match(/^\/api(?:\/v1)?\/skills\/sql\/revisions\/([^/]+)$/)
  const sqlRevokeBase = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)\/revoke$/)
  const sqlAccessBase = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)\/access$/)
  const sqlAccessItem = path.match(/^\/api(?:\/v1)?\/skills\/sql\/([^/]+)\/access\/([^/]+)$/)

  // An agent/<agent>/ row is written by an admin who may write that agent (callerMayWriteAgent): ONE check for every
  // non-GET route below, before any of them reads or writes. The checks further down do not hold an admin to its tenant,
  // and SQLite has no row-level security. A decision on a revision counts as a write of its skill. A refusal is the
  // not-there answer. A fleet agent token is not an admin: its own narrowing is further down, unchanged.
  if (isAdmin && method !== 'GET') {
    const segment = (sqlSkillIdMatch ?? sqlFilesBase ?? sqlFilesItem ?? sqlRevokeBase ?? sqlAccessBase ?? sqlAccessItem)?.[1]
    let targetId = segment === undefined ? null : decodeSegment(segment)
    if (sqlRevisionDecide) {
      const revisionId = Number(decodeSegment(sqlRevisionDecide[1]))
      targetId = Number.isInteger(revisionId) && revisionId > 0 ? (await getRevisionDetail(revisionId))?.skill_id ?? null : null
    }
    if (targetId?.startsWith('agent/') && !await callerMayWriteAgent(ctx, targetId.split('/')[1] ?? '')) {
      json(res, { error: 'not_found' }, 404)
      return true
    }
  }

  if (sqlSkillsBase && method === 'GET') {
    let rows = isAdmin ? await listAllSkills() : (callerTenantId ? await listSkillsForTenant(callerTenantId) : [])
    if (fleetAgent) {
      const granted = callerTenantId ? await listSkillIdsGrantedTo(callerTenantId) : new Set<string>()
      rows = rows.filter(r => !otherAgentRow(r.id) || granted.has(r.id))
      const have = new Set(rows.map(r => r.id))
      rows = [...rows, ...(await listLiveSkills()).filter(r => fleetReadable(r.id, r.tenant_id) && !have.has(r.id))]
    }
    // The Skills screen lists from here (the rows are the source of truth, the files are the loader's cache). For the ADMIN each
    // row says whether its canonical SKILL.md is on disk, so the screen can badge "file missing" instead of hiding the row:
    // true / false for the global/<name> and agent/<agent>/<name> ids, null for an id that has no single canonical file (a tenant
    // skill is generated per agent). Machine facts: nobody else gets the field.
    if (isAdmin) {
      json(res, { skills: rows.map(r => ({ ...r, file_present: skillFilePresent(r.id) })) })
      return true
    }
    json(res, { skills: rows })
    return true
  }

  if (sqlSkillsBase && method === 'POST') {
    if (fleetAgent) { await countFleetSkillDenial(''); json(res, { error: 'forbidden', hint: 'A fleet agent token changes its own agent skills only (PUT agent/<name>/<skill>)' }, 403); return true }
    if (!isAdmin && !callerTenantId) { json(res, { error: 'forbidden', hint: 'No tenant scope' }, 403); return true }
    const body = await readBody(req)
    const parsed = parseObjectBody<{ name?: string; description?: string; content?: string; is_global?: boolean }>(res, body)
    if (parsed === null) return true
    const { name, description, content, is_global } = parsed
    if (typeof name !== 'string' || !name.trim()) { json(res, { error: 'required', field: 'name', hint: 'name is required' }, 400); return true }
    if (typeof content !== 'string' || !content.trim()) { json(res, { error: 'required', field: 'content', hint: 'content is required' }, 400); return true }
    if (is_global && !isAdmin) { json(res, { error: 'forbidden', hint: 'Only admin can set is_global' }, 403); return true }
    // A global row is written by a global admin only: refused here, before the write (a tenant admin used to reach the database and get its 403 there).
    if (is_global && !requireGlobalSkillWriter(ctx)) return true
    // description: null has always meant "none" on this route (it is stored as ''), so it stays; any other non-string is a 400.
    if (!requireStringFields(res, { description: description ?? undefined }, ['description'])) return true
    // is_global: null has always meant "not global" here (`is_global ?? false`), so it stays; any other non-boolean is a 400.
    if (!requireBooleanFields(res, { is_global: is_global ?? undefined }, ['is_global'])) return true
    const tenantId = callerTenantId ?? 'fleet'
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64)
    const id = `${tenantId}-${slug}`
    if (await getSkill(id)) { json(res, { error: 'conflict', hint: 'A skill with this name already exists for this tenant' }, 409); return true }
    const result = await createSkill({ id, name: name.trim(), description: description ?? '', content, tenant_id: tenantId, is_global: is_global ?? false, created_by: ctx.auth?.kind === 'session' ? (ctx.auth.user ?? null) : null }, actor, {}, { gatePrivilege: true })
    if (result.outcome === 'pending') {
      json(res, { ok: true, status: 'pending_review', revision: result.revision.seq, touches_privilege: result.revision.touches_privilege === 1 }, 202)
      return true
    }
    // Phase 1 of the file->SQL-only migration: push this
    // write to disk immediately rather than waiting for the next startup
    // regen. No-op (skipped) for non-fleet skills and while SKILL_SQL_REGEN
    // is off.
    await regenSingleSkillFile(id)
    json(res, { ok: true, skill: result.skill }, 201)
    return true
  }

  if (sqlSkillIdMatch && method === 'GET') {
    const id = decodeSegment(sqlSkillIdMatch[1])
    if (id === null) return badSegment()
    const row = await getSkill(id)
    if (!row) { json(res, { error: 'not_found' }, 404); return true }
    // A skill that is not live is for the admin to see: everybody else gets the answer for a skill that is not there.
    if (!isAdmin && row.status !== 'live') { json(res, { error: 'not_found' }, 404); return true }
    if (!isAdmin && !fleetReadable(id, row.tenant_id)) {
      if (!callerTenantId) { json(res, { error: 'not_found' }, 404); return true }
      if (row.tenant_id !== callerTenantId || otherAgentRow(id)) {
        const grants = await listSkillAccess(id)
        if (!grants.some(g => g.tenant_id === callerTenantId)) { json(res, { error: 'not_found' }, 404); return true }
      }
    }
    json(res, row)
    return true
  }

  if (sqlSkillIdMatch && method === 'PUT') {
    const id = decodeSegment(sqlSkillIdMatch[1])
    if (id === null) return badSegment()
    const existing = await getSkill(id)
    // A file-backed id (global/<dir>, agent/<agent>/<dir>) that has no row yet is CREATED by
    // the PUT (the admin, or the agent for its own id): the skill writers are DB-first, so an agent that
    // has the content must be able to create the row, not just patch an existing one. A global row is
    // 'fleet'; an agent row carries the agent's home tenant (src/db/skill-home.ts).
    const createSpec = existing ? null : fileBackedSkillSpec(id)
    if (fleetAgent && !isOwnAgentSkill(id)) { await countFleetSkillDenial(id); json(res, { error: 'forbidden', hint: 'A fleet agent token changes its own agent skills only' }, 403); return true }
    if (!existing && !(createSpec && (isAdmin || isOwnAgentSkill(id)))) { json(res, { error: 'not_found' }, 404); return true }
    if (existing && !isAdmin && !fleetAgent && callerTenantId !== existing.tenant_id) { json(res, { error: 'not_found' }, 404); return true }
    // Same rule as GET: a skill that is not live (revoked, waiting for review, expired) is the admin's. Everybody else gets
    // the answer for a skill that is not there, so a revoke freezes the text and the write does not tell the id exists.
    if (existing && !isAdmin && existing.status !== 'live') { json(res, { error: 'not_found' }, 404); return true }
    // A global row (is_global = 1) is written by a global admin only; a tenant admin is refused before the write.
    if ((existing?.is_global === 1 || createSpec?.isGlobal === true) && !requireGlobalSkillWriter(ctx)) return true
    const body = await readBody(req)
    let parsed = parseObjectBody<{ name?: string; description?: string; content?: string; is_global?: boolean }>(res, body)
    if (parsed === null) return true
    if (parsed.is_global !== undefined && !isAdmin) { json(res, { error: 'forbidden', hint: 'Only admin can set is_global' }, 403); return true }
    // After the 403/404 decisions above, before anything is written: a wrong type changes nothing (null content or
    // description would hit a NOT NULL column and answer 500).
    if (!requireStringFields(res, parsed, ['name', 'description', 'content'])) return true
    // is_global was read by truthiness: the string "false" or the number 1 made a skill global. Only a boolean is a flag.
    if (!requireBooleanFields(res, parsed, ['is_global'])) return true
    // a promotion of a tenant row to a global one (is_global true) is a global write: refused before it, as every other global writer
    if (parsed.is_global === true && !requireGlobalSkillWriter(ctx)) return true
    if (createSpec) {
      if (typeof parsed.content !== 'string' || !parsed.content.trim()) { json(res, { error: 'required', field: 'content', hint: 'content is required to create a skill' }, 400); return true }
      const tenantId = await resolveNewSkillRowTenant(id)
      if (tenantId === null) { json(res, { error: 'conflict', hint: SHARED_AGENT_SKILL_HINT }, 409); return true }
      let result: CreateSkillResult
      try {
        result = await createSkill({
          id, name: createSpec.name, description: parsed.description ?? parseSkillDescription(parsed.content),
          content: parsed.content, tenant_id: tenantId, is_global: createSpec.isGlobal,
          created_by: ctx.auth?.kind === 'session' ? (ctx.auth.user ?? null) : null,
        }, actor, {}, { gatePrivilege: true })
      } catch (err) {
        if (!isSkillIdTakenError(err)) throw err
        json(res, { error: 'conflict', hint: SKILL_ID_TAKEN_HINT }, 409)
        return true
      }
      if (result.outcome === 'pending') {
        json(res, { ok: true, status: 'pending_review', revision: result.revision.seq, touches_privilege: result.revision.touches_privilege === 1 }, 202)
        return true
      }
      await regenSingleSkillFile(id)
      json(res, { ok: true, skill: result.skill }, 201)
      return true
    }
    // The description column mirrors the frontmatter (that is what the loader and the list show):
    // new content without an explicit description carries its frontmatter description along.
    if (typeof parsed.content === 'string' && parsed.description === undefined) {
      const fmDescription = parseSkillDescription(parsed.content)
      if (fmDescription) parsed = { ...parsed, description: fmDescription }
    }
    // The status is checked again inside the write for everybody but the admin: a revoke that committed after the read
    // above (the body can be slow) must not be written over. 'not_found' = the row is not live (or gone): the not-there answer.
    const result = await updateSkill(id, parsed, actor, {}, { requireLive: !isAdmin, gatePrivilege: true })
    if (result.outcome === 'rejected_combo') {
      json(res, { error: 'invalid_value', field: parsed.name !== undefined ? 'name' : 'is_global', hint: 'A name or is_global change cannot be combined with a privilege-gated content or description change; send them as two separate requests' }, 400)
      return true
    }
    if (result.outcome === 'pending') {
      json(res, { ok: true, status: 'pending_review', revision: result.revision.seq, touches_privilege: result.revision.touches_privilege === 1 }, 202)
      return true
    }
    // Reached by admin too only on a concurrent delete between the read above and the write: same answer either way.
    if (result.outcome === 'not_found') { json(res, { error: 'not_found' }, 404); return true }
    await regenSingleSkillFile(id)
    json(res, { ok: true, skill: result.skill })
    return true
  }

  if (sqlSkillIdMatch && method === 'DELETE') {
    const id = decodeSegment(sqlSkillIdMatch[1])
    if (id === null) return badSegment()
    if (fleetAgent && !isOwnAgentSkill(id)) { await countFleetSkillDenial(id); json(res, { error: 'forbidden', hint: 'A fleet agent token changes its own agent skills only' }, 403); return true }
    const existing = await getSkill(id)
    if (!existing) { json(res, { error: 'not_found' }, 404); return true }
    if (!isAdmin && !fleetAgent && callerTenantId !== existing.tenant_id) { json(res, { error: 'not_found' }, 404); return true }
    // Same rule as GET and PUT: a skill that is not live is the admin's, everybody else gets the not-there answer.
    if (!isAdmin && existing.status !== 'live') { json(res, { error: 'not_found' }, 404); return true }
    // A global row is written by a global admin only: the route-level refusal, before the write (the database refusal is the second lock).
    if (existing.is_global === 1 && !requireGlobalSkillWriter(ctx)) return true
    const companionFiles = await listSkillFiles(id)   // read before the delete removes them
    // Same compare-and-set as the PUT: the delete happens only while the row is live (a revoke can commit between the
    // read above and here); refused = the answer for an id that is not there, and no file is touched.
    // A GLOBAL skill row (is_global = 1, id global/<x>) is written by a privileged database context only, and the main-agent
    // bearer (an admin token of the default tenant) runs in a tenant context. Every authz decision above is already made, by the
    // same code as before; the global admin deleting a global/<x> row goes through the named system job, which only lifts the
    // database context for that one transaction (and filters on the tenant of the row read above). Everything else, a tenant
    // admin included, takes the path it always took (a refusal by the database is a 403 at the request handler, never a 500).
    const viaGlobalJob = isGlobalAdmin(ctx) && id.startsWith('global/') && existing.is_global === 1
    const deleted = viaGlobalJob
      ? await deleteGlobalSkill(id, actor, { tenant_id: existing.tenant_id })
      : await deleteSkill(id, actor, {}, { requireLive: !isAdmin })
    if ((viaGlobalJob || !isAdmin) && !deleted) { json(res, { error: 'not_found' }, 404); return true }
    // The file is only a generated cache of the row: drop it too, or the loader
    // keeps serving a skill the DB no longer has (a hand-edited file is kept).
    const file = await removeGeneratedSkillFile(id, existing.content, existing.tenant_id, companionFiles)
    // The row is gone but the file stays (edited by hand, or it could not be removed): the loader goes on serving it,
    // and the answer says so.
    const fileKept = file.reason === 'modified_on_disk' || file.reason === 'unlink_error'
    json(res, fileKept ? { ok: true, file_kept: true } : { ok: true })
    return true
  }

  // --- companion files (scripts/, references/, ...) of a skill: skill_files ---
  // Same visibility/ownership rules as the skill row itself (GET: owner, grantee
  // or admin; write: owner tenant or admin). The rel path is ONE percent-encoded
  // segment (scripts%2Frun.sh). Writes go to the DB, then the on-disk copy is
  // regenerated from it.
  const filesId = sqlFilesBase ?? sqlFilesItem
  if (filesId) {
    const id = decodeSegment(filesId[1])
    if (id === null) return badSegment()
    const skill = await getSkill(id)
    if (!skill) { json(res, { error: 'not_found' }, 404); return true }
    if (!isAdmin && skill.status !== 'live') { json(res, { error: 'not_found' }, 404); return true } // same rule as GET of the skill itself
    const canWrite = isAdmin || (fleetAgent ? isOwnAgentSkill(id) : callerTenantId === skill.tenant_id)
    const canRead = canWrite || fleetReadable(id, skill.tenant_id) || (!!callerTenantId && (await listSkillAccess(id)).some(g => g.tenant_id === callerTenantId))
    if (!canRead) { json(res, { error: 'not_found' }, 404); return true }
    const fileView = (f: { rel_path: string; content: Buffer; mode: number; updated_at: number }) =>
      ({ rel_path: f.rel_path, size: f.content.length, mode: f.mode, updated_at: f.updated_at })

    if (sqlFilesBase && method === 'GET') {
      json(res, { files: (await listSkillFiles(id)).map(fileView) })
      return true
    }

    if (sqlFilesItem && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
      const rawRel = decodeSegment(sqlFilesItem[2])
      if (rawRel === null) return badSegment()
      const rel = normalizeSkillRelPath(rawRel)
      if (!rel) { json(res, { error: 'invalid_value', field: 'rel_path', hint: 'Relative posix path without .., empty segments or backslashes; SKILL.md itself is the skill content' }, 400); return true }

      if (method === 'GET') {
        const f = await getSkillFile(id, rel)
        if (!f) { json(res, { error: 'not_found' }, 404); return true }
        json(res, { ...fileView(f), content_base64: f.content.toString('base64') })
        return true
      }

      if (!canWrite) { if (fleetAgent) await countFleetSkillDenial(id); json(res, { error: 'not_found' }, 404); return true }
      // A companion file of a global skill is written by a global admin only (PUT and DELETE alike).
      if (skill.is_global === 1 && !requireGlobalSkillWriter(ctx)) return true

      if (method === 'DELETE') {
        const f = await getSkillFile(id, rel)
        if (!f) { json(res, { error: 'not_found' }, 404); return true }
        await deleteSkillFile(id, rel, actor)
        // Drop the generated copy too: removed while it still equals the deleted row; a copy somebody edited by hand is
        // moved aside, not left in place where the boot-time companion import would seed it back without a review.
        await removeGeneratedCompanionFile(id, rel, f.content, skill.tenant_id, true)
        json(res, { ok: true })
        return true
      }

      let raw: Buffer
      try { raw = await readBody(req, { maxBytes: Math.ceil(MAX_SKILL_FILE_BYTES * 4 / 3) + 4096 }) } catch (err) {
        if (err instanceof RequestBodyTooLargeError) { json(res, { error: 'limit_exceeded', hint: `File too large (max ${MAX_SKILL_FILE_BYTES} bytes)` }, 413); return true }
        throw err
      }
      const parsed = parseObjectBody<{ content?: unknown; content_base64?: unknown; mode?: unknown }>(res, raw)
      if (parsed === null) return true
      const hasText = typeof parsed.content === 'string'
      const hasB64 = typeof parsed.content_base64 === 'string'
      if (hasText === hasB64) { json(res, { error: 'required', field: 'content', hint: 'Send exactly one of content (utf-8 text) or content_base64' }, 400); return true }
      if (hasB64 && !/^[A-Za-z0-9+/]*={0,2}$/.test(parsed.content_base64 as string)) { json(res, { error: 'invalid_value', field: 'content_base64', hint: 'Not valid base64' }, 400); return true }
      const bytes = hasText ? Buffer.from(parsed.content as string, 'utf-8') : Buffer.from(parsed.content_base64 as string, 'base64')
      if (bytes.length > MAX_SKILL_FILE_BYTES) { json(res, { error: 'limit_exceeded', hint: `File too large (max ${MAX_SKILL_FILE_BYTES} bytes)` }, 413); return true }
      if (parsed.mode !== undefined && (typeof parsed.mode !== 'number' || !Number.isInteger(parsed.mode))) { json(res, { error: 'invalid_value', field: 'mode', hint: 'mode must be an integer (permission bits)' }, 400); return true }
      const isNew = !await getSkillFile(id, rel)
      if (isNew && await countSkillFiles(id) >= MAX_SKILL_FILES_PER_SKILL) { json(res, { error: 'limit_exceeded', hint: `At most ${MAX_SKILL_FILES_PER_SKILL} companion files per skill` }, 400); return true }
      const result = await putSkillFile(id, rel, bytes, parsed.mode as number | undefined, actor, {}, { gatePrivilege: true })
      if (result.outcome === 'pending') {
        json(res, { ok: true, status: 'pending_review', revision: result.revision.seq, touches_privilege: result.revision.touches_privilege === 1 }, 202)
        return true
      }
      const regen = await regenSingleSkillFile(id, true)   // an explicit write always reaches disk, like PUT /api/skills/:name
      if (regen.reason === 'write_error') { json(res, { error: 'internal_error', hint: 'Saved to the DB, but the on-disk copy could not be written' }, 500); return true }
      json(res, { ok: true, file: fileView(result.file) }, isNew ? 201 : 200)
      return true
    }
  }

  // Pending skill revisions (quarantine, step 3 decide route): admin DASHBOARD SESSION only, never an agent token
  // or a tenant session -- this is a human reviewing and deciding a proposal that already exists, not a pre-approval
  // of a future action (the /api/approvals category system is for that other shape), so it follows the is_global /
  // requireLive-bypass pattern (isAdmin + ctx.auth.kind === 'session') rather than that system.
  const isAdminSession = isAdmin && ctx.auth?.kind === 'session'

  if (sqlRevisionsPending && method === 'GET') {
    if (!isAdminSession) { json(res, { error: 'forbidden', hint: 'Admin dashboard session only' }, 403); return true }
    json(res, { revisions: await listPendingRevisions() })
    return true
  }

  if (sqlRevisionDecide && method === 'POST') {
    if (!isAdminSession) { json(res, { error: 'forbidden', hint: 'Admin dashboard session only' }, 403); return true }
    const idRaw = decodeSegment(sqlRevisionDecide[1])
    if (idRaw === null) return badSegment()
    const revisionId = Number(idRaw)
    if (!Number.isInteger(revisionId) || revisionId <= 0) {
      json(res, { error: 'invalid_value', field: 'id', hint: 'Revision id must be a positive integer' }, 400); return true
    }
    const body = await readBody(req)
    const parsed = parseObjectBody<{ decision?: unknown; reason?: unknown }>(res, body)
    if (parsed === null) return true
    if (parsed.decision !== 'activate' && parsed.decision !== 'reject') {
      json(res, { error: 'invalid_value', field: 'decision', hint: 'decision must be "activate" or "reject"' }, 400); return true
    }
    // A revision of a global row is decided by a global admin only: refused before the decision (a missing revision is still the 404 below).
    const revisionTarget = await getRevisionDetail(revisionId)
    const revisionSkill = revisionTarget ? await getSkill(revisionTarget.skill_id) : null
    if (revisionSkill?.is_global === 1 && !requireGlobalSkillWriter(ctx)) return true
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : null
    const result = await decideSkillRevision(revisionId, parsed.decision, actor, reason)
    if (result.outcome === 'not_found') { json(res, { error: 'not_found' }, 404); return true }
    if (result.outcome === 'self_approval_forbidden') {
      json(res, { error: 'forbidden', hint: 'Cannot activate a revision you submitted yourself; a different admin must decide it' }, 403)
      return true
    }
    if (result.outcome === 'not_pending') {
      // The CAS (status='pending' at the time of the UPDATE) missed: someone else decided it first. Canonical
      // status_conflict, same shape as the kanban move guard -- current_status for a caller that may re-read it.
      const current = await getRevisionDetail(revisionId)
      json(res, { error: 'status_conflict', reason: 'not_pending', current_status: current?.status ?? null, hint: 'Already decided; re-read the revision before deciding again' }, 409)
      return true
    }
    if (result.outcome === 'skill_not_decidable') {
      // The skill moved out of the state this proposal assumed (revoked, deleted, or already activated by a
      // concurrent decide) between the propose and this decide. Refused rather than silently reviving/overwriting it.
      json(res, { error: 'status_conflict', reason: 'skill_not_decidable', hint: 'The skill is no longer in the state this proposal assumed (revoked, deleted, or changed by another decision); re-read it before deciding again' }, 409)
      return true
    }
    if (result.outcome === 'stale_proposal') {
      json(res, { error: 'status_conflict', reason: 'stale_proposal', hint: 'The skill\'s live state (text, description or companion files) changed since this proposal was submitted; re-read the diff before deciding again' }, 409)
      return true
    }
    if (result.outcome === 'corrupt_proposal') {
      json(res, { error: 'internal_error', hint: 'The proposal\'s stored text or companion files no longer match the hash recorded with it' }, 500)
      return true
    }
    if (result.skillId) {
      // The files the activation dropped: their generated copies leave the disk too (byte-equal ones are removed). The
      // regen below only writes, so without this an old script stays on disk and the boot-time companion import copies
      // it back into the live skill without a review. A copy somebody edited by hand is not deleted (it may hold work
      // the database does not have) and is not left in place either, where the import would seed it back: it is moved
      // aside (quarantineModified). Before the regen.
      for (const f of result.removedFiles ?? []) {
        await removeGeneratedCompanionFile(result.skillId, f.rel_path, f.content, result.tenantId ?? 'fleet', true)
      }
      // Disk regen after the transaction, same rule as every other skill write path (db/ never calls skill-regen.js).
      const regen = await regenSingleSkillFile(result.skillId, true)
      if (regen.reason === 'write_error') { json(res, { error: 'internal_error', hint: 'Activated, but the on-disk copy could not be written' }, 500); return true }
    }
    json(res, { ok: true, outcome: result.outcome })
    return true
  }

  if (sqlRevisionItem && method === 'GET') {
    if (!isAdminSession) { json(res, { error: 'forbidden', hint: 'Admin dashboard session only' }, 403); return true }
    const idRaw = decodeSegment(sqlRevisionItem[1])
    if (idRaw === null) return badSegment()
    const revisionId = Number(idRaw)
    if (!Number.isInteger(revisionId) || revisionId <= 0) {
      json(res, { error: 'invalid_value', field: 'id', hint: 'Revision id must be a positive integer' }, 400); return true
    }
    const detail = await getRevisionDetail(revisionId)
    if (!detail) { json(res, { error: 'not_found' }, 404); return true }
    // A create has no live state yet: its placeholder row already holds the PROPOSED text and description, so reading the
    // skill would compare the proposal with itself (the page then shows no change and enables Approve).
    const isCreate = detail.action === 'create'
    const current = isCreate ? undefined : await getSkill(detail.skill_id)
    // The live state the proposal is compared with: the text, the description and the companion files (a live file the
    // proposal leaves out is deleted by the activation). Read only, behind the same admin dashboard session check.
    json(res, {
      revision: detail,
      current_content: current?.content ?? null,
      current_description: current?.description ?? null,
      current_files: isCreate ? [] : await listLiveSkillFiles(detail.skill_id),
    })
    return true
  }

  // The write trail of a skill (skill_revisions): who changed it, when, and the hashes of the text and the files, never
  // the text. Admin only, decided BEFORE anything is looked up: a fleet agent or a tenant user gets the same 403 for a
  // skill that exists, one that was deleted and one that never did, so the endpoint tells them nothing about an id.
  if (sqlRevisionsBase && method === 'GET') {
    const id = decodeSegment(sqlRevisionsBase[1])
    if (id === null) return badSegment()
    if (!isAdmin) { json(res, { error: 'forbidden', hint: 'Admin only' }, 403); return true }
    json(res, { skill_id: id, revisions: await listSkillRevisions(id) })
    return true
  }

  // Revoke a live skill in one step: live -> disabled, the 'revoke' row in the trail, and the generated files taken away
  // at once. Admin only, held twice (the RBAC row refuses a fleet agent token and a tenant role before this code runs, and
  // the check here is the second lock), and it says so before it looks the id up, so a refusal tells nothing about the
  // id. Bringing a skill back is not part of this route.
  if (sqlRevokeBase && method === 'POST') {
    const id = decodeSegment(sqlRevokeBase[1])
    if (id === null) return badSegment()
    if (!isAdmin) { json(res, { error: 'forbidden', hint: 'Admin only' }, 403); return true }
    // Revoking a global row is a global admin's act: refused before the write (not_found is still the answer for an id that is not there).
    const revokeTarget = await getSkill(id)
    if (revokeTarget?.is_global === 1 && !requireGlobalSkillWriter(ctx)) return true
    let parsed: { reason?: unknown } = {}
    try { parsed = JSON.parse((await readBody(req)).toString()) } catch { json(res, { error: 'parse_error', hint: 'Invalid JSON' }, 400); return true }
    const reason = typeof parsed?.reason === 'string' ? parsed.reason.trim() : ''
    if (!reason) { json(res, { error: 'required', field: 'reason', hint: 'reason is required: say why the skill is withdrawn' }, 400); return true }
    if (reason.length > MAX_REVOKE_REASON_CHARS) { json(res, { error: 'invalid_value', field: 'reason', hint: `reason is at most ${MAX_REVOKE_REASON_CHARS} characters` }, 400); return true }

    const result = await revokeSkill(id, actor, reason)
    if (result.outcome === 'not_found') { json(res, { error: 'not_found' }, 404); return true }
    if (result.outcome === 'not_live') {
      // Already disabled is the answer a second revoke gets; a skill waiting for review (or expired) is not live either.
      if (result.status === 'disabled') json(res, { error: 'disabled', current_status: result.status, hint: 'The skill is already disabled' }, 409)
      else json(res, { error: 'not_live', current_status: result.status, hint: 'Only a live skill can be revoked' }, 409)
      return true
    }
    // The rows are already disabled for good: a failure to regenerate must not turn the answer into an error, the caller
    // gets what happened to the files instead. The global skill and every cascaded copy are regenerated one by one (a
    // failure on one does not stop the others) and the answer is the sum.
    const cascaded = result.cascaded
    const outcomes: RevokeFilesOutcome[] = []
    const quarantined: string[] = []
    for (const regenId of [id, ...cascaded]) {
      try {
        // forceEnabled: an explicit revoke takes the files away even when the file regeneration switch is off (on a
        // skill that is not live the call only removes, it never writes), so the switch cannot keep a withdrawn skill loadable.
        const regen = await regenSingleSkillFile(regenId, true)
        quarantined.push(...(regen.quarantined ?? []))
        outcomes.push(regen.reason === 'quarantined' ? 'quarantined'
          : regen.reason === 'write_error' ? 'error'
          : regen.reason === null && !regen.skipped ? 'removed'
          : 'none')
      } catch (err) {
        outcomes.push('error')
        logger.error({ err, skillId: regenId }, 'skill revoke: regenerating the files failed (the skill is disabled)')
      }
    }
    json(res, { ok: true, id, status: 'disabled', cascaded, files: summarizeRevokeFiles(outcomes), ...(quarantined.length ? { quarantined } : {}) })
    return true
  }

  if (sqlAccessBase && method === 'GET') {
    const id = decodeSegment(sqlAccessBase[1])
    if (id === null) return badSegment()
    if (!isAdmin) { json(res, { error: 'forbidden', hint: 'Admin only' }, 403); return true }
    const existing = await getSkill(id)
    if (!existing) { json(res, { error: 'not_found' }, 404); return true }
    json(res, { access: await listSkillAccess(id) })
    return true
  }

  if (sqlAccessBase && method === 'POST') {
    const id = decodeSegment(sqlAccessBase[1])
    if (id === null) return badSegment()
    if (!isAdmin) { json(res, { error: 'forbidden', hint: 'Admin only' }, 403); return true }
    const existing = await getSkill(id)
    if (!existing) { json(res, { error: 'not_found' }, 404); return true }
    if (existing.is_global === 1 && !requireGlobalSkillWriter(ctx)) return true
    const body = await readBody(req)
    const parsed = parseObjectBody<{ tenant_id?: string }>(res, body)
    if (parsed === null) return true
    if (typeof parsed.tenant_id !== 'string' || !parsed.tenant_id) { json(res, { error: 'required', field: 'tenant_id', hint: 'tenant_id is required' }, 400); return true }
    await grantSkillAccess(id, parsed.tenant_id, ctx.auth?.kind === 'session' ? ctx.auth.user : undefined)
    // A granted tenant skill also lands under the grantee tenant's agents.
    await regenSingleSkillFile(id)
    json(res, { ok: true })
    return true
  }

  if (sqlAccessItem && method === 'DELETE') {
    const [, rawId, rawTenantId] = sqlAccessItem
    const id = decodeSegment(rawId)
    const tenantId = decodeSegment(rawTenantId)
    if (id === null || tenantId === null) return badSegment()
    if (!isAdmin) { json(res, { error: 'forbidden', hint: 'Admin only' }, 403); return true }
    const accessTarget = await getSkill(id)
    if (accessTarget?.is_global === 1 && !requireGlobalSkillWriter(ctx)) return true
    const ok = await revokeSkillAccess(id, tenantId)
    if (!ok) { json(res, { error: 'not_found' }, 404); return true }
    // Drop the generated copy from the agents that only qualified through this grant.
    await regenSingleSkillFile(id)
    json(res, { ok: true })
    return true
  }

  return false
}
