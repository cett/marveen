import type http from 'node:http'
import { SkillContentTooLargeError, SkillFrontmatterNameError } from '../skill-files.js'
import { json } from './http-helpers.js'

/** The hint of a refused frontmatter name, shared by the route answer and the archive importer's refusal. */
export function frontmatterNameHint(err: SkillFrontmatterNameError): string {
  return `The frontmatter name of the skill holds a line terminator (${err.which}). Put the name on one line, with no CR, U+2028 or U+2029 in it.`
}

/** The hint of a skill over the ceiling, shared by the route answer and the archive importer's refusal. */
export function contentTooLargeHint(err: SkillContentTooLargeError): string {
  return `Skill content too large (${err.bytes} bytes, max ${err.limit} bytes). Keep SKILL.md short and move long material into companion files.`
}

/**
 * What a client sees when a skill write is refused by assertSkillContentAcceptable (thrown by the db-layer writers of
 * `skills.content`): 413 limit_exceeded for a text over the ceiling, 400 invalid_value for a frontmatter name with a line
 * terminator, with the reason in the hint, not the generic 500. One answer for every route that writes a skill (create, edit, sync,
 * approve), because the rule is enforced below the routes: the central handler of the web server answers what a route lets through,
 * and a route that catches around a writer (the two creates) calls this first. An archive import is the exception: it goes on per
 * skill, so the refused one is named in `refused` with the same hint. Returns true when it answered, false when `err` is something else.
 */
export function answerSkillContentRefused(err: unknown, res: http.ServerResponse): boolean {
  if (err instanceof SkillContentTooLargeError) {
    json(res, { error: 'limit_exceeded', field: 'content', hint: contentTooLargeHint(err) }, 413)
    return true
  }
  if (err instanceof SkillFrontmatterNameError) {
    json(res, { error: 'invalid_value', field: 'content', hint: frontmatterNameHint(err) }, 400)
    return true
  }
  return false
}
