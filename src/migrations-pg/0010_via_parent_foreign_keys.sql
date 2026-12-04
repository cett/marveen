-- 0010: foreign keys with ON DELETE CASCADE on the six via_parent child tables. PG-only (no SQLite twin: the SQLite side has
-- no foreign keys on these tables, and its delete paths are the explicit ones of the code).
--
-- Why: the child policy shows a child only through a visible parent. A child whose parent row is gone is therefore invisible
-- to every tenant and stays in the table for ever. The explicit child deletes in the code are the first line; this is the
-- second: a delete path that forgets its children loses them with the parent, which is what the policy already assumes.
--
-- What this file does, in order:
--   1. refuses to run when a child row has no parent: one exception per run, naming the table and the count. A failed
--      migration refuses the boot, so the message must be readable by whoever is at the keyboard. The count is read as the
--      system context the runner applies this file in (FORCE row-level security does not hide a row from it);
--   2. adds the six foreign keys, plain and validated (no NOT VALID), each ON DELETE CASCADE. The FK columns already have a
--      leading index in the baseline (idx_kanban_events_card, idx_kanban_comments_card, idx_idea_comments_idea,
--      idx_idea_status_log_idea) or are the leading column of the primary key (kanban_card_labels, skill_revision_files),
--      so no index is added.
--
-- The runner runs this file in one transaction with its schema_version row; there is no COMMIT, ROLLBACK or BEGIN here.

DO $$
DECLARE
  t    record;
  n    bigint;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      ('kanban_card_events', 'card_id', 'kanban_cards'),
      ('kanban_card_labels', 'card_id', 'kanban_cards'),
      ('kanban_comments', 'card_id', 'kanban_cards'),
      ('idea_comments', 'idea_id', 'idea_box'),
      ('idea_status_log', 'idea_id', 'idea_box'),
      ('skill_revision_files', 'revision_id', 'skill_revisions')
    ) AS v(child, fk, parent)
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %I c WHERE c.%I IS NOT NULL AND NOT EXISTS (SELECT 1 FROM %I p WHERE p.id = c.%I)',
      t.child, t.fk, t.parent, t.fk
    ) INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'migration 0010 refused: % orphan row(s) in %, whose % has no parent row in %', n, t.child, t.fk, t.parent
        USING HINT = 'Delete or repair the orphan rows first; the read-only count is: npm run orphan-children-count';
    END IF;
  END LOOP;
END
$$;

ALTER TABLE kanban_card_events
  ADD CONSTRAINT kanban_card_events_card_id_fkey FOREIGN KEY (card_id) REFERENCES kanban_cards (id) ON DELETE CASCADE;
ALTER TABLE kanban_card_labels
  ADD CONSTRAINT kanban_card_labels_card_id_fkey FOREIGN KEY (card_id) REFERENCES kanban_cards (id) ON DELETE CASCADE;
ALTER TABLE kanban_comments
  ADD CONSTRAINT kanban_comments_card_id_fkey FOREIGN KEY (card_id) REFERENCES kanban_cards (id) ON DELETE CASCADE;
ALTER TABLE idea_comments
  ADD CONSTRAINT idea_comments_idea_id_fkey FOREIGN KEY (idea_id) REFERENCES idea_box (id) ON DELETE CASCADE;
ALTER TABLE idea_status_log
  ADD CONSTRAINT idea_status_log_idea_id_fkey FOREIGN KEY (idea_id) REFERENCES idea_box (id) ON DELETE CASCADE;
ALTER TABLE skill_revision_files
  ADD CONSTRAINT skill_revision_files_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES skill_revisions (id) ON DELETE CASCADE;
