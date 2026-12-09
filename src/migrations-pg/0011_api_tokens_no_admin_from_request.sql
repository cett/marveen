-- 0011: an api_tokens row that carries the role 'admin' is written by a privileged context only. PG-only policy change, no data
-- change, no SQLite twin (the SQLite side has no row-level security).
--
-- Why: the policy of 0009 (tenant_isolation, FOR ALL) lets a tenant context and an agent context write every api_tokens row
-- of its own tenant, so any request context could mint a new admin token, turn an existing token into one (UPDATE role),
-- demote or delete an existing admin token. The authority itself was writable from inside a request. After this file an admin
-- row is written by a privileged context (system, admin) only: the mint, the rotation and the revocation of an admin token
-- all are, because the new version of the row is an admin row, and a delete or a demotion of one does not find the row. A named
-- privileged job, entered by the route after its own authorization decision, is the only way for a request to do it. Everything
-- that is not an admin row keeps the tenant rule.
--
-- What this file does: replaces the one FOR ALL policy of api_tokens by one PERMISSIVE policy per command.
--   api_tokens_select  USING: tenant OR privileged (unchanged: the auth lookup, listing and the cross-tenant wall behave as before)
--   api_tokens_insert  WITH CHECK: (tenant AND role <> 'admin') OR privileged (a write that LEAVES an admin row is refused, 42501)
--   api_tokens_update  USING and WITH CHECK: (tenant AND role <> 'admin') OR privileged
--   api_tokens_delete  USING: (tenant AND role <> 'admin') OR privileged
-- Effect on an existing admin row from a request context: the row is invisible to UPDATE and DELETE (USING), so the statement
-- affects 0 rows and raises nothing (NOT 42501): a revoke, a demotion to viewer and a delete all leave the row as it was. The
-- INSERT of an admin row and the UPDATE that raises a row to admin still raise 42501 (WITH CHECK). SELECT sees admin rows as before.
--
-- REVERT (restores the policy text of 0009; nothing else depends on this file):
--   DROP POLICY api_tokens_select ON api_tokens;
--   DROP POLICY api_tokens_insert ON api_tokens;
--   DROP POLICY api_tokens_update ON api_tokens;
--   DROP POLICY api_tokens_delete ON api_tokens;
--   CREATE POLICY tenant_isolation ON api_tokens FOR ALL
--     USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()))
--     WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
--   DELETE FROM schema_version WHERE version = 11;   -- only when the runner row has to go too (the runner records the file)
--
-- The runner runs this file in one transaction with its schema_version row; there is no COMMIT, ROLLBACK or BEGIN here.

DROP POLICY tenant_isolation ON api_tokens;

CREATE POLICY api_tokens_select ON api_tokens FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));

CREATE POLICY api_tokens_insert ON api_tokens FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND role <> 'admin') OR (SELECT app.privileged()));

CREATE POLICY api_tokens_update ON api_tokens FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND role <> 'admin') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND role <> 'admin') OR (SELECT app.privileged()));

CREATE POLICY api_tokens_delete ON api_tokens FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND role <> 'admin') OR (SELECT app.privileged()));
