// The switches of the memory maintenance command, as a leaf with no import: scripts/with-config.ts asks it before it reads the
// configuration snapshot (which opens the database), and scripts/memory-maintenance.ts asks it again for a direct run.

export const MEMORY_MAINTENANCE_USAGE = 'usage: memory-maintenance --apply | --dry-run'

/** Exactly one of the two switches, else undefined. Writing is asked for by name: a forgotten or mistyped switch must not delete anything. */
export function memoryMaintenanceMode(args: readonly string[]): 'apply' | 'dry-run' | undefined {
  if (args.length !== 1) return undefined
  if (args[0] === '--apply') return 'apply'
  return args[0] === '--dry-run' ? 'dry-run' : undefined
}
