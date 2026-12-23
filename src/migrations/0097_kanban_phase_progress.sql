-- 0097: a kanban card gets a phase and a percent (S4b). Both columns are nullable, with no default and no backfill.
-- phase: one of plan, dev, gates, ci, review, qa, merge, measure, or NULL. progress: a whole number 0..100, or NULL.
-- The route refuses any other value with a 400 before it writes; the CHECKs are the last line of defence. The SQLite
-- twin of src/migrations-pg/0015_kanban_phase_progress.sql: the default test suite still runs on in-memory SQLite.
ALTER TABLE kanban_cards ADD COLUMN phase TEXT
  CHECK (phase IS NULL OR phase IN ('plan', 'dev', 'gates', 'ci', 'review', 'qa', 'merge', 'measure'));
ALTER TABLE kanban_cards ADD COLUMN progress INTEGER
  CHECK (progress IS NULL OR (progress >= 0 AND progress <= 100));
