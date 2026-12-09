-- 0011: an api_tokens row that carries the role 'admin' is written by a privileged context only. PG-only policy change, no data
-- change, no SQLite twin (the SQLite side has no row-level security).
--
-- Why: the policy of 0009 (tenant_isolation, FOR ALL) lets a tenant context and an agent context write every api_tokens row
-- of its own tenant, so any request context could mint a new admin token, or turn an existing token into one (UPDATE role).
-- The authority itself was writable from inside a request. After this file a write that LEAVES a row with role 'admin' is
-- refused (42501) unless the context is privileged (system, admin): the mint, the rotation and the revocation of an admin
-- token all do, because the new version of the row is an admin row. A named privileged job, entered by the route after its own
-- authorization decision, is the only way for a request to do it. Everything that is not an admin row keeps the tenant rule.
--
-- What this file does: replaces the one policy of api_tokens. USING (what a context may see and target) is unchanged, so
-- reading, listing and the cross-tenant wall behave as before; only WITH CHECK (what a write may leave behind) gains the
-- role condition. The shape is the one dashboard_users has had since 0009.
--
-- REVERT (restores the policy text of 0009; nothing else depends on this file):
--   DROP POLICY tenant_isolation ON api_tokens;
--   CREATE POLICY tenant_isolation ON api_tokens FOR ALL
--     USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()))
--     WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
--   DELETE FROM schema_version WHERE version = 11;   -- only when the runner row has to go too (the runner records the file)
--
-- The runner runs this file in one transaction with its schema_version row; there is no COMMIT, ROLLBACK or BEGIN here.

DROP POLICY tenant_isolation ON api_tokens;
CREATE POLICY tenant_isolation ON api_tokens FOR ALL
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND role <> 'admin') OR (SELECT app.privileged()));
