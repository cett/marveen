-- 0012: an approval is REQUESTED by a request context and DECIDED by a privileged context only. PG-only policy and trigger
-- change, no data change, no SQLite twin (the SQLite side has no row-level security and no such guard).
--
-- Why: the policy of 0009 (tenant_isolation, FOR ALL) lets a tenant context and an agent context write every approvals row of
-- its own tenant, so an agent request could INSERT a row that is already approved, or UPDATE its own pending row to
-- `status = 'approved', resolved_via = 'dashboard_session'`. The decision is the authority an approval stands for, and only the
-- route stopped it. The database cannot tell a request (INSERT) from a decision (UPDATE) by a row policy alone, and a WITH
-- CHECK sees only the NEW row, while the legitimate consume update leaves an approved row approved. So there are two parts:
--
--   1. The one FOR ALL policy `tenant_isolation` is replaced by one policy per command (all PERMISSIVE, as the catalog cells
--      require). SELECT and UPDATE carry the expression of 0009 unchanged, so reading, listing and the cross-tenant wall behave
--      as before. DELETE is privileged-only (a request context could erase the record of a consumed approval; the one writer,
--      the tenant delete, runs in an admin context). INSERT adds the request rule: a request context may insert a PENDING row with no decision
--      column set (resolved_by, resolved_via, resolved_at, the consume and use columns); a privileged context (system, admin)
--      inserts anything.
--   2. A BEFORE UPDATE trigger `approvals_decision_guard` on approvals: when the context is NOT privileged, an UPDATE that
--      changes ANY column except the five consume columns (consumed_at, consumed_by, consumed_ref, used_at, used_ref) is
--      refused with SQLSTATE 42501. The consume columns stay writable to a request context ONCE: an agent is the normal
--      consumer of an approved row, but a consume column can only go from NULL to a value, and only on an approved row. A value
--      already set is never changed or cleared (clearing consumed_at would replay a single-use approval). The rule is "everything but the consume columns", not a list of decision columns, so a column added
--      later is protected until a migration says otherwise (fail closed), and the columns that steer a decision (human_only,
--      content_hash, action_payload, timeout_at) are covered too.
--
-- The decision itself is written by the named job `approval-decide` (system context, E2-a), which is privileged, and by the
-- timeout sweeper (system) and the tenant delete (admin context): none of them is refused. Only a request context is.
--
-- REVERT (restores the state of 0009; nothing else depends on this file):
--   DROP TRIGGER approvals_decision_guard ON approvals;
--   DROP FUNCTION public.approvals_decision_guard();
--   DROP POLICY approvals_select ON approvals;
--   DROP POLICY approvals_insert ON approvals;
--   DROP POLICY approvals_update ON approvals;
--   DROP POLICY approvals_delete ON approvals;
--   CREATE POLICY tenant_isolation ON approvals FOR ALL
--     USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()))
--     WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));
--   DELETE FROM schema_version WHERE version = 12;   -- only when the runner row has to go too (the runner records the file)
--
-- The runner runs this file in one transaction with its schema_version row; there is no COMMIT, ROLLBACK or BEGIN here.

DROP POLICY tenant_isolation ON approvals;

CREATE POLICY approvals_select ON approvals FOR SELECT
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));

CREATE POLICY approvals_insert ON approvals FOR INSERT
  WITH CHECK (
    (tenant_id = (SELECT app.tenant())
       AND status = 'pending' AND resolved_by IS NULL AND resolved_via IS NULL AND resolved_at IS NULL
       AND consumed_at IS NULL AND consumed_by IS NULL AND consumed_ref IS NULL AND used_at IS NULL AND used_ref IS NULL)
    OR (SELECT app.privileged())
  );

-- UPDATE: the row stays in its tenant; WHICH columns change is the trigger below (a row policy sees only the new row).
CREATE POLICY approvals_update ON approvals FOR UPDATE
  USING (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()))
  WITH CHECK (tenant_id = (SELECT app.tenant()) OR (SELECT app.privileged()));

CREATE POLICY approvals_delete ON approvals FOR DELETE
  USING ((SELECT app.privileged()));

-- SECURITY INVOKER (the default): the context it reads is the caller's. The search_path is pinned so a name in it cannot be
-- shadowed; everything else is schema-qualified. A NULL role (no context) is not privileged: the COALESCE makes that explicit.
CREATE FUNCTION public.approvals_decision_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
  AS $$
BEGIN
  IF COALESCE((SELECT app.privileged()), false) THEN
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['consumed_at', 'consumed_by', 'consumed_ref', 'used_at', 'used_ref'])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['consumed_at', 'consumed_by', 'consumed_ref', 'used_at', 'used_ref']) THEN
    RAISE EXCEPTION 'approvals: only a privileged context changes more than the consume columns'
      USING ERRCODE = '42501';
  END IF;
  -- A consume column is set once: NULL to a value, on an approved row. A value already there is never changed or cleared
  -- (clearing consumed_at or used_at would use a single-use approval a second time).
  IF (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
     OR (OLD.consumed_by IS NOT NULL AND NEW.consumed_by IS DISTINCT FROM OLD.consumed_by)
     OR (OLD.consumed_ref IS NOT NULL AND NEW.consumed_ref IS DISTINCT FROM OLD.consumed_ref)
     OR (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at)
     OR (OLD.used_ref IS NOT NULL AND NEW.used_ref IS DISTINCT FROM OLD.used_ref) THEN
    RAISE EXCEPTION 'approvals: a consume column that is set cannot be changed or cleared'
      USING ERRCODE = '42501';
  END IF;
  IF OLD.status <> 'approved'
     AND (NEW.consumed_at IS DISTINCT FROM OLD.consumed_at OR NEW.consumed_by IS DISTINCT FROM OLD.consumed_by
          OR NEW.consumed_ref IS DISTINCT FROM OLD.consumed_ref OR NEW.used_at IS DISTINCT FROM OLD.used_at
          OR NEW.used_ref IS DISTINCT FROM OLD.used_ref) THEN
    RAISE EXCEPTION 'approvals: a consume column is written on an approved row only'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER approvals_decision_guard BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION public.approvals_decision_guard();
