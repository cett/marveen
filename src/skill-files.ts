// Companion files of a skill (scripts/, references/, ...): the pure rules shared
// by the DB layer, the API and the on-disk generation. They live in the
// skill_files table (migration 0063); SKILL.md itself is skills.content.

import { frontmatterNameTerminator } from './web/skill-frontmatter-name.js'

export const MAX_SKILL_FILE_BYTES = 5 * 1024 * 1024
export const MAX_SKILL_FILES_PER_SKILL = 200

/**
 * The ceiling of SKILL.md itself (skills.content), in UTF-8 bytes. A companion file has MAX_SKILL_FILE_BYTES; the text of the skill had
 * none, so a tenant user could write content as large as the request body cap (20 MiB), and the tenant-skill gate and the regen read
 * it. The longest live skill is about 57 KB (measured 2026-12-01), so 256 KiB leaves room and still bounds every read of the column.
 *
 * ONE rule, enforced in the db layer by assertSkillContentWithinCeiling at EVERY writer of `skills.content` (the structural cell in
 * src/__tests__/skill-content-ceiling.test.ts reads the sources and fails for a writer that does not call it). A write is refused
 * when the content it WRITES is over the ceiling, so a row that is over it already (none is, today) stays readable and deletable,
 * can be rewritten to a size within the ceiling, and cannot be written again at a size over it, grown or not. A write that does not
 * carry content (a rename, a description) is not a write of the content and passes.
 */
export const MAX_SKILL_CONTENT_BYTES = 256 * 1024

export class SkillContentTooLargeError extends Error {
  readonly bytes: number
  readonly limit = MAX_SKILL_CONTENT_BYTES
  constructor(bytes: number) {
    super(`skill content is ${bytes} bytes, the maximum is ${MAX_SKILL_CONTENT_BYTES} bytes`)
    this.name = 'SkillContentTooLargeError'
    this.bytes = bytes
  }
}

/** Throws SkillContentTooLargeError when `content` is over MAX_SKILL_CONTENT_BYTES (UTF-8). */
export function assertSkillContentWithinCeiling(content: string): void {
  // cheap exit: a UTF-16 unit takes at most 3 UTF-8 bytes (a surrogate pair is 4 bytes for 2 units), so a short string cannot be over
  if (content.length * 3 <= MAX_SKILL_CONTENT_BYTES) return
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_SKILL_CONTENT_BYTES) throw new SkillContentTooLargeError(bytes)
}

/** A `name:` line of the frontmatter holds a line terminator other than `\n` (see frontmatterNameTerminator). `which` names it. */
export class SkillFrontmatterNameError extends Error {
  readonly which: string
  constructor(which: string) {
    super(`the frontmatter name of a skill holds a line terminator (${which})`)
    this.name = 'SkillFrontmatterNameError'
    this.which = which
  }
}

/**
 * The ONE check every writer of `skills.content` runs on the text it writes: the ceiling (SkillContentTooLargeError) and the
 * frontmatter name lint (SkillFrontmatterNameError). A write is refused BEFORE any row, trail row or revision exists. Rows that are
 * like this already are not touched (none is, today: measured 2026-12-01); a rewrite of such a row with the same text is refused
 * like any new write. The structural cell in src/__tests__/skill-content-ceiling.test.ts fails for a writer that does not call it.
 */
export function assertSkillContentAcceptable(content: string): void {
  assertSkillContentWithinCeiling(content)
  const which = frontmatterNameTerminator(content)
  if (which) throw new SkillFrontmatterNameError(which)
}

const MAX_REL_PATH_LENGTH = 200

/**
 * Normalize a companion file path: posix, relative, no '.', '..', empty or
 * backslash segments, no NUL/control characters, and never the skill's own
 * SKILL.md at the root. Returns null for anything else.
 */
export function normalizeSkillRelPath(input: string): string | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_REL_PATH_LENGTH) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(input)) return null
  if (input.startsWith('/')) return null
  const parts = input.split('/')
  if (parts.some(p => p === '' || p === '.' || p === '..')) return null
  const rel = parts.join('/')
  if (rel === 'SKILL.md') return null
  return rel
}

/** 0755 when any execute bit is set, else 0644: what the generated file gets. */
export function sanitizeSkillFileMode(mode: number | null | undefined): number {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return 0o644
  return (mode & 0o111) !== 0 ? 0o755 : 0o644
}
