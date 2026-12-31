-- The reference database of the proof (OUTSIDE-STEPS.md step 7), as docs/pg-provisioning.md makes a database, with the
-- new role names. Run by the superuser, connected to postgres. The window and both rehearsals run this same file.
CREATE DATABASE fleet_ref OWNER fleet_owner;
\connect fleet_ref
CREATE EXTENSION vector;
CREATE EXTENSION unaccent;
