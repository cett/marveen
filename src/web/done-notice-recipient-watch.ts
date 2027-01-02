// Change detection for the done-notice recipient (vault-reserved.ts). The HTTP, binding and export paths cannot change
// the entry without a signed-in admin, but a program of the same OS user can still write the vault file directly. That
// is not preventable here; it is noticed: the dashboard route stores the fingerprint of what the owner saved, and at
// start and hourly the vault value is compared with it. A difference is journalled and the owner is told. It detects,
// it does not prevent: the sender does not check the fingerprint.
import { createHash } from 'node:crypto'
import { systemJob } from '../db/background-jobs.js'
import { writeAdminAuditLog } from '../db.js'
import { getSystemConfigUncached, setSystemConfig, deleteSystemConfig } from '../db/system-config.js'
import { logger } from '../logger.js'
import { deliverToChannel } from '../notify.js'
import { readDoneNoticeRecipient } from './vault.js'

export const DONE_NOTICE_FINGERPRINT_KEY = 'done_notice_recipient_fingerprint'
const CHECK_INTERVAL_MS = 60 * 60 * 1000

/** SHA-256 of the address as the sender compares it (trimmed, lower-cased). */
export function recipientFingerprint(address: string): string {
  return createHash('sha256').update(address.trim().toLowerCase(), 'utf-8').digest('hex')
}

/** Called by the dashboard route after a signed-in admin saved the entry. */
export async function rememberDoneNoticeRecipient(address: string): Promise<void> {
  await setSystemConfig(DONE_NOTICE_FINGERPRINT_KEY, recipientFingerprint(address))
}

/** Called by the dashboard route after a signed-in admin deleted the entry. */
export async function forgetDoneNoticeRecipient(): Promise<void> {
  await deleteSystemConfig(DONE_NOTICE_FINGERPRINT_KEY)
}

export type RecipientCheck = 'unchanged' | 'changed' | 'unreadable'

// What the owner was last told about, so one difference is one message and not one an hour. Per process on purpose:
// a restart reports a still-standing difference once more.
let reported: string | null = null

const STATE_TEXT = {
  missing: 'a bejegyzés hiányzik a vaultból',
  not_saved_by_owner: 'a bejegyzést nem a dashboardon mentették',
  different: 'a bejegyzés eltér a dashboardon utoljára mentettől',
} as const

export async function checkDoneNoticeRecipient(): Promise<RecipientCheck> {
  const saved = (await getSystemConfigUncached(DONE_NOTICE_FINGERPRINT_KEY))?.value ?? null
  let current: string | null
  try {
    const value = readDoneNoticeRecipient()
    current = value === null ? null : recipientFingerprint(value)
  } catch (err) {
    // No comparison is possible; the sender sends nothing in this state either.
    logger.warn({ error: (err as Error).name }, 'done-notice recipient check: the vault cannot be read')
    return 'unreadable'
  }
  if (current === saved) {
    reported = null
    return 'unchanged'
  }
  const state = current === null ? 'missing' : saved === null ? 'not_saved_by_owner' : 'different'
  const key = current ?? 'missing'
  if (reported === key) return 'changed'
  const fingerprint = current?.slice(0, 8) ?? null
  logger.warn({ state, fingerprint }, 'done-notice recipient differs from what the owner saved')
  await writeAdminAuditLog('system', 'security.done_notice_recipient_changed', 'vault.done_notice_recipient', { state, fingerprint })
  const delivered = await deliverToChannel(
    `Kész-értesítő címzett: ${STATE_TEXT[state]}. Ha nem te változtattad, nézd meg a Vault oldalt, ` +
    'és mentsd újra a címzettet bejelentkezve.',
  )
  // A message that did not arrive is tried again at the next check.
  if (delivered) reported = key
  return 'changed'
}

/** One check now and one every hour. Returns the timer for shutdown. */
export function startDoneNoticeRecipientWatch(): NodeJS.Timeout {
  const check = systemJob('done-notice-recipient-watch', () => {
    checkDoneNoticeRecipient().catch((err) => logger.warn({ err }, 'done-notice recipient check failed'))
  })
  check()
  return setInterval(check, CHECK_INTERVAL_MS)
}
