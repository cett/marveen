// A scheduled task whose name is also a skill of the running agent counts as a use of that skill.
//
// The skill-usage hook sees only an explicit open or run of a skill. A scheduled task runs from its own body, so a skill
// that is the recipe of a schedule looks unused although it runs every day. The runner writes the row itself
// (source 'schedule'), server side, after the prompt was delivered.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT, MAIN_AGENT_ID } from '../config.js'
import { logger } from '../logger.js'
import { logSkillUsage } from '../db.js'
import { agentDir } from './agent-config.js'

/** The skill-name alphabet of the capture hook (scripts/hooks/skill-usage-capture.py): no slash, no leading dot. */
const SKILL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.@+-]*$/

/**
 * Where a skill name can resolve from for an agent: global, install level, agent local and the agent's config alias.
 * The same four roots the capture hook uses for a `/name` prompt, so both paths agree on what a skill of the agent is.
 */
export function skillRootsFor(agentName: string): string[] {
  const cwd = agentName === MAIN_AGENT_ID ? PROJECT_ROOT : agentDir(agentName)
  return [
    join(homedir(), '.claude', 'skills'),
    join(PROJECT_ROOT, '.claude', 'skills'),
    join(cwd, '.claude', 'skills'),
    join(cwd, '.claude-config', 'skills'),
  ]
}

export function isAgentSkill(agentName: string, name: string): boolean {
  if (!SKILL_NAME.test(name)) return false
  return skillRootsFor(agentName).some((root) => existsSync(join(root, name, 'SKILL.md')))
}

/**
 * Record one delivered scheduled run as a skill use, when the task name is a skill of the agent. The row carries the
 * TASK's tenant (the caller runs this inside that tenant's block), like the task_runs row of the same delivery.
 * Never throws: a failed measurement must not turn a delivered task into an error.
 */
export async function recordScheduledSkillUse(taskName: string, agentName: string, tenantId: string): Promise<void> {
  try {
    if (!isAgentSkill(agentName, taskName)) return
    await logSkillUsage(agentName, taskName, 'tool_call', null, 'schedule', tenantId)
  } catch (err) {
    logger.warn({ err, task: taskName, agent: agentName }, 'schedule-runner: skill usage row not written')
  }
}
