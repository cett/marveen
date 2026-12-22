-- 0014: an agent's own skills move from 'fleet' to the agent's HOME TENANT. PG-only data change, no schema change, no
-- SQLite twin (the SQLite side has no row-level security, and a 'fleet' row stays a valid install skill there).
--
-- Why: the writers now stamp the home tenant of the agent on a new row (src/db/skill-home.ts). A row left as 'fleet' can
-- be written by a privileged context only, so the agent could not save or delete the skills it already has.
--
-- Which rows: skills and skill_revisions with tenant_id 'fleet' and an id agent/<agent>/<dir> (not global). The revisions of
-- a skill that was deleted move too: left behind, they would collide with the revision sequence of a new skill of that id.
-- skill_files and skill_revision_files follow their parent row. Only the owner column changes.
--
-- Home tenant, the rule of getServedTenantIds: the tenants the agent is the main agent of (not disabled) plus its enabled
-- availability rows. 0 served -> 'default', 1 -> that tenant, 2 or more -> the row stays 'fleet' (a shared agent; named below).
-- An agent part that is not spelled as an agent id (and is no main agent) stays 'fleet' as well.
--
-- Reverse (for a code rollback, run by the owner as one block). VALID ONLY WHILE 14 IS THE HIGHEST APPLIED VERSION: the
-- block takes the row of 14 out, so that the next deploy runs this file again.
--   BEGIN;
--   SET LOCAL app.role = 'system';
--   SELECT count(*) FROM skills WHERE is_global = 0 AND id LIKE 'agent/%/%';
--   SELECT count(*) FROM skill_revisions WHERE skill_id LIKE 'agent/%/%'
--     AND NOT EXISTS (SELECT 1 FROM skills k WHERE k.id = skill_revisions.skill_id AND k.is_global = 1);
--   UPDATE skills          SET tenant_id = 'fleet' WHERE is_global = 0 AND id LIKE 'agent/%/%';
--   UPDATE skill_revisions SET tenant_id = 'fleet' WHERE skill_id LIKE 'agent/%/%'
--     AND NOT EXISTS (SELECT 1 FROM skills k WHERE k.id = skill_revisions.skill_id AND k.is_global = 1);
--   DELETE FROM schema_version WHERE version = 14 AND NOT EXISTS (SELECT 1 FROM schema_version WHERE version > 14);
--   COMMIT;
-- The DELETE must report 1. 0 means a later migration is applied, and then 0014 does not run again by itself: the agent/
-- rows stay 'fleet' and an agent cannot save its own skills after the next deploy, with no error at deploy time. After a 1
-- the older build starts without MARVEEN_PG_ALLOW_NEWER_DATABASE, and the next deploy applies 0014 again.
-- What to expect: the first UPDATE reports the number the first count gave (all agent/ skills), the second UPDATE the
-- number of the second count (all their revisions, of deleted skills too). Rows of shared agents are 'fleet' already and
-- are counted as well. The SET LOCAL line is needed: row-level security is forced on the owner too, and without it the
-- counts and the UPDATEs all answer 0 with no error. (Before this migration every agent/ row was 'fleet'.)

CREATE TEMP TABLE agent_skill_home ON COMMIT DROP AS
WITH served AS (
  SELECT main_agent_id AS agent_id, id AS tenant_id FROM tenants WHERE main_agent_id IS NOT NULL AND disabled_at IS NULL
  UNION
  SELECT agent_id, tenant_id FROM tenant_agent_availability WHERE enabled = 1
), agents AS (
  SELECT split_part(id, '/', 2) AS agent_id FROM skills
   WHERE tenant_id = 'fleet' AND is_global = 0 AND id ~ '^agent/[^/]+/[^/]+$'
  UNION
  SELECT split_part(skill_id, '/', 2) FROM skill_revisions
   WHERE tenant_id = 'fleet' AND skill_id ~ '^agent/[^/]+/[^/]+$'
)
SELECT a.agent_id, count(s.tenant_id) AS served_tenants, COALESCE(min(s.tenant_id), 'default') AS tenant_id
  FROM agents a LEFT JOIN served s ON s.agent_id = a.agent_id
 WHERE a.agent_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    OR a.agent_id IN (SELECT main_agent_id FROM tenants WHERE main_agent_id IS NOT NULL)
 GROUP BY a.agent_id;

DO $$
DECLARE shared text;
BEGIN
  SELECT string_agg(agent_id, ', ' ORDER BY agent_id) INTO shared FROM agent_skill_home WHERE served_tenants >= 2;
  IF shared IS NOT NULL THEN
    RAISE NOTICE 'skills of shared agents stay fleet: %', shared;
  END IF;
END
$$;

-- Revisions first: their filter reads skills.is_global only, which the second statement does not change.
UPDATE skill_revisions v SET tenant_id = h.tenant_id
  FROM agent_skill_home h
 WHERE v.tenant_id = 'fleet' AND v.skill_id ~ '^agent/[^/]+/[^/]+$' AND h.agent_id = split_part(v.skill_id, '/', 2)
   AND h.served_tenants < 2
   AND NOT EXISTS (SELECT 1 FROM skills k WHERE k.id = v.skill_id AND k.is_global = 1);

UPDATE skills s SET tenant_id = h.tenant_id
  FROM agent_skill_home h
 WHERE s.tenant_id = 'fleet' AND s.is_global = 0 AND s.id ~ '^agent/[^/]+/[^/]+$' AND h.agent_id = split_part(s.id, '/', 2)
   AND h.served_tenants < 2;
