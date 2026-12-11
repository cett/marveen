-- 0013: an AGENT request never writes the eight authority tables of the control plane. PG-only policy change, no data change,
-- no SQLite twin (the SQLite side has no row-level security).
--
-- Tables: egress_allowlist, cost_budgets, vault_secret_acl, vault_bindings, device_keys, tenant_channel_bindings,
-- channel_allowed_chats, partner_senders.
--
-- Why: the policy of 0009 (tenant_isolation, FOR ALL) lets a tenant context and an agent context write every row of its own
-- tenant, so any SQL reachable from an agent request could widen the egress allowlist, raise a budget, grant a secret to an agent,
-- bind a secret to an environment variable, mint a device key, or add a channel binding, an allowed chat or a partner sender. Every
-- legitimate writer of these tables is an admin route (a tenant admin or a global admin context) or a system job; none is an agent
-- request (the matrix of the previous commits pins each). app.role() is 'agent' for a request that carries an agent id
-- (runAsRequest), so the policy can tell an agent request from a tenant one without a new function or a job.
--
-- What this file does: per table the one FOR ALL policy tenant_isolation is replaced by one PERMISSIVE policy per command.
-- SELECT is the expression of 0009 unchanged (reading, listing and the cross-tenant wall behave as before, an agent still reads
-- its tenant's rows). INSERT, UPDATE and DELETE become
--     (tenant_id = app.tenant() AND app.role() IS DISTINCT FROM 'agent') OR app.privileged()
-- (UPDATE: USING and WITH CHECK both). IS DISTINCT FROM, not <>: a context with no role is NULL and is not an agent, but it has no
-- tenant either, so the tenant condition refuses it. A tenant context writes exactly the rows it wrote before (a row that names
-- another tenant, such as the hard coded default tenant of vault_bindings and device_keys, is refused or untouched exactly as
-- before); the privileged contexts (system, admin) are untouched. For an agent context an INSERT is refused (42501) and an UPDATE or
-- DELETE finds no target row (the statement runs and changes nothing).
--
-- REVERT (restores the policy text of 0009; nothing else depends on this file). For each table T in the list above, as the owner:
--   DROP POLICY T_select ON T;  DROP POLICY T_insert ON T;  DROP POLICY T_update ON T;  DROP POLICY T_delete ON T;
--   CREATE POLICY tenant_isolation ON T FOR ALL
--     USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()))
--     WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
--   and, once, DELETE FROM schema_version WHERE version = 13;   -- only when the runner row has to go too (the runner records the file)
--
-- The runner runs this file in one transaction with its schema_version row; there is no COMMIT, ROLLBACK or BEGIN here.

DROP POLICY tenant_isolation ON egress_allowlist;
CREATE POLICY egress_allowlist_select ON egress_allowlist FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY egress_allowlist_insert ON egress_allowlist FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY egress_allowlist_update ON egress_allowlist FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY egress_allowlist_delete ON egress_allowlist FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON cost_budgets;
CREATE POLICY cost_budgets_select ON cost_budgets FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY cost_budgets_insert ON cost_budgets FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY cost_budgets_update ON cost_budgets FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY cost_budgets_delete ON cost_budgets FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON vault_secret_acl;
CREATE POLICY vault_secret_acl_select ON vault_secret_acl FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY vault_secret_acl_insert ON vault_secret_acl FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY vault_secret_acl_update ON vault_secret_acl FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY vault_secret_acl_delete ON vault_secret_acl FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON vault_bindings;
CREATE POLICY vault_bindings_select ON vault_bindings FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY vault_bindings_insert ON vault_bindings FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY vault_bindings_update ON vault_bindings FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY vault_bindings_delete ON vault_bindings FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON device_keys;
CREATE POLICY device_keys_select ON device_keys FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY device_keys_insert ON device_keys FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY device_keys_update ON device_keys FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY device_keys_delete ON device_keys FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON tenant_channel_bindings;
CREATE POLICY tenant_channel_bindings_select ON tenant_channel_bindings FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY tenant_channel_bindings_insert ON tenant_channel_bindings FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY tenant_channel_bindings_update ON tenant_channel_bindings FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY tenant_channel_bindings_delete ON tenant_channel_bindings FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON channel_allowed_chats;
CREATE POLICY channel_allowed_chats_select ON channel_allowed_chats FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY channel_allowed_chats_insert ON channel_allowed_chats FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY channel_allowed_chats_update ON channel_allowed_chats FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY channel_allowed_chats_delete ON channel_allowed_chats FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));

DROP POLICY tenant_isolation ON partner_senders;
CREATE POLICY partner_senders_select ON partner_senders FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
CREATE POLICY partner_senders_insert ON partner_senders FOR INSERT
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY partner_senders_update ON partner_senders FOR UPDATE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()))
  WITH CHECK ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
CREATE POLICY partner_senders_delete ON partner_senders FOR DELETE
  USING ((tenant_id = (SELECT app.tenant()) AND (SELECT app.role()) IS DISTINCT FROM 'agent') OR (SELECT app.privileged()));
