-- The backup grants of the reference database, after its baseline. Run by the superuser, connected to fleet_ref.
GRANT USAGE ON SCHEMA public, app TO fleet_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO fleet_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO fleet_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE fleet_owner IN SCHEMA public GRANT SELECT ON TABLES TO fleet_backup;
ALTER DEFAULT PRIVILEGES FOR ROLE fleet_owner IN SCHEMA public GRANT SELECT ON SEQUENCES TO fleet_backup;
