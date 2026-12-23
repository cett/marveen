// The named refusals of the skill writers, one text each so every route says the same thing. All three are 409
// `conflict`. None of them names a tenant: the caller learns that the write cannot be done, not whose row is in the way.

import { isUniqueViolationOn } from './unique-violation.js'

/**
 * An own skill of an agent that serves more than one tenant (no home tenant, src/db/skill-home.ts). The same text for a
 * new skill and for an existing one the caller does not see, so the answer does not say whether a record is there.
 */
export const SHARED_AGENT_SKILL_HINT = 'This agent serves more than one tenant, so its own skills cannot be saved here. Ask an administrator.'

/** A create that hit a row the caller does not see (a record of this id already exists outside the caller's scope). */
export const SKILL_ID_TAKEN_HINT = 'A record of this skill already exists outside your scope, so it cannot be created here. Ask an administrator.'

/** A delete that removed nothing although the row exists: the files stay, or the next regeneration would disagree. */
export const SKILL_ROW_KEPT_HINT = 'The record of this skill cannot be deleted in your scope, so nothing was removed. Ask an administrator.'

/** An assignment where some unassigned agent keeps the skill: the rest of the assignment HAS been carried out. */
export const SKILL_UNASSIGN_KEPT_HINT = 'The assignment was saved, but an unassigned agent keeps this skill: its record cannot be deleted in your scope. Ask an administrator.'

/**
 * True for the unique violation of a skill create: the id of the row, or the revision sequence of an earlier row of the
 * same id. SQLite reports a primary key violation under its own code, which isUniqueViolationOn does not take.
 */
export function isSkillIdTakenError(err: unknown): boolean {
  if (isUniqueViolationOn(err, 'skills.id') || isUniqueViolationOn(err, 'skill_revisions.skill_id, skill_revisions.seq')) return true
  return err instanceof Error
    && (err as Error & { code?: unknown }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
    && err.message.includes('UNIQUE constraint failed: skills.id')
}
