// The system_config key that records that the one-time settings purge (inert-settings-purge.ts) has run.
// A leaf with no imports: scripts/backup-keep.ts reads it, and must not load the database layer to do so.
export const INERT_PURGE_MARKER_KEY = 'settings_inert_purge_v1'
