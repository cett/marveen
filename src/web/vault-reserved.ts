// Vault ids with a rule of their own. A leaf module on purpose (no imports): the vault itself and the helpers that
// load it must not pull config.ts in (see src/paths.ts).

// The one outside recipient of the automatic done-card notice (scripts/send-digest-email.py reads it at send time
// through scripts/done-notice-recipient.mjs). It is the sender's recipient pin, so:
//   - only a person logged in as a global admin writes or deletes it (routes/connectors.ts),
//   - no generic path reads it: getSecret() answers null, setSecret()/deleteSecret() refuse (vault.ts), so a binding,
//     a resolver script, a provider key id or an import source that names it gets nothing,
//   - the fleet export leaves it out and the fleet import does not write it (fleet-transfer.ts).
export const DONE_NOTICE_RECIPIENT_ID = 'done-notice-recipient'

/** True for the reserved recipient id, surrounding blanks ignored (the write route trims the id it stores). */
export function isDoneNoticeRecipientId(id: unknown): boolean {
  return typeof id === 'string' && id.trim() === DONE_NOTICE_RECIPIENT_ID
}

// Exactly one plain ASCII address: no display name, list, comment, quoting or blanks. The Python sender applies the
// same pattern to what it reads (_PLAIN_ADDRESS in scripts/send-digest-email.py); a test holds the two together.
const PLAIN_ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/
export const MAX_ADDRESS_LENGTH = 254

export function isPlainAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ADDRESS_LENGTH && PLAIN_ADDRESS.test(value)
}
