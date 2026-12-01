import type http from 'node:http'
import { SkillContentTooLargeError } from '../skill-files.js'
import { json } from './http-helpers.js'

/**
 * What a client sees when a skill write carries more text than the ceiling allows (assertSkillContentWithinCeiling, thrown by the
 * db-layer writers of `skills.content`): 413 limit_exceeded with the limit in the hint, not the generic 500. One answer for every
 * route that writes a skill (create, edit, import, sync, approve), because the rule is enforced below the routes. Returns true when it
 * answered, false when `err` is something else.
 */
export function answerSkillContentTooLarge(err: unknown, res: http.ServerResponse): boolean {
  if (!(err instanceof SkillContentTooLargeError)) return false
  json(res, {
    error: 'limit_exceeded',
    field: 'content',
    hint: `Skill content too large (${err.bytes} bytes, max ${err.limit} bytes). Keep SKILL.md short and move long material into companion files.`,
  }, 413)
  return true
}
