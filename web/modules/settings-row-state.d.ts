export interface RowFlags {
  /** The field is disabled: the API refuses a saved value for this key. */
  readOnly: boolean
  /** The "restart required" badge: an editable key that the registry marks requiresRestart. */
  restartBadge: boolean
}

export function rowFlags(def: object & { envOnly?: boolean; requiresRestart?: boolean }): RowFlags
