-- 0015: a kanban card gets a PHASE and a PERCENT (S4b of the fleet live view plan). Both columns are nullable, with no
-- default and no backfill: an existing card reads NULL ("not stated") until someone writes it.
--
-- phase     one of plan, dev, gates, ci, review, qa, merge, measure, or NULL.
-- progress  a whole number 0..100, or NULL. bigint, the baseline rule for an SQLite INTEGER (the parity test checks it);
--           the app driver parses int8 to a number.
--
-- The CHECK constraints are the last line of defence: the route refuses any other value with a 400 before it writes
-- (no rounding, no clamping). A rollout note for the owner: the previous build does NOT start on the new schema. Its
-- boot check finds migration 15 applied without a file for it and refuses. For a code rollback either start that build with
-- MARVEEN_PG_ALLOW_NEWER_DATABASE=1 in the process environment (no data is lost: it does not read the two columns), or run
-- the block below first (it drops them).
--
-- Reverse (for a code rollback, run by the owner as one block). VALID ONLY WHILE 15 IS THE HIGHEST APPLIED VERSION:
-- the block takes the row of 15 out, so the next deploy runs this file again.
--   BEGIN;
--   SET LOCAL app.role = 'system';
--   SELECT count(*) FROM kanban_cards WHERE phase IS NOT NULL OR progress IS NOT NULL;
--   ALTER TABLE kanban_cards DROP CONSTRAINT IF EXISTS kanban_cards_progress_check;
--   ALTER TABLE kanban_cards DROP CONSTRAINT IF EXISTS kanban_cards_phase_check;
--   ALTER TABLE kanban_cards DROP COLUMN IF EXISTS progress;
--   ALTER TABLE kanban_cards DROP COLUMN IF EXISTS phase;
--   DELETE FROM schema_version WHERE version = 15 AND NOT EXISTS (SELECT 1 FROM schema_version WHERE version > 15);
--   COMMIT;
-- The DELETE must report 1. The count above is the number of cards whose phase or percent would be lost by the drop:
-- take a backup first if it is not 0.

ALTER TABLE kanban_cards
  ADD COLUMN phase text,
  ADD COLUMN progress bigint,
  ADD CONSTRAINT kanban_cards_phase_check CHECK (
    phase IS NULL OR phase IN ('plan', 'dev', 'gates', 'ci', 'review', 'qa', 'merge', 'measure')
  ),
  ADD CONSTRAINT kanban_cards_progress_check CHECK (
    progress IS NULL OR (progress >= 0 AND progress <= 100)
  );
