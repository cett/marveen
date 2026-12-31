// The stored avatar of the main agent: store/main-agent-avatar.<ext>. Installations that uploaded one before the
// rename have store/marveen-avatar.<ext>; it is still read, and the next upload replaces it with the new name.

import { existsSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { STORE_DIR } from '../config.js'

export const MAIN_AGENT_AVATAR_NAME = 'main-agent-avatar'
/** Read only, never written. */
export const LEGACY_MAIN_AGENT_AVATAR_NAME = 'marveen-avatar'

/** Probe order: every extension of the current name comes before the former name. */
const EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp']
const NAMES = [MAIN_AGENT_AVATAR_NAME, LEGACY_MAIN_AGENT_AVATAR_NAME]
const candidates = (): string[] => NAMES.flatMap((name) => EXTENSIONS.map((ext) => join(STORE_DIR, `${name}${ext}`)))

/** The avatar file to serve, or null when none is stored. */
export function findMainAgentAvatar(): string | null {
  return candidates().find((file) => existsSync(file)) ?? null
}

/** Deletes the stored avatar under both names, before a new one is written. */
export function removeMainAgentAvatar(): void {
  for (const file of candidates()) if (existsSync(file)) unlinkSync(file)
}

/** Where an upload with this extension is written. */
export function mainAgentAvatarTarget(ext: string): string {
  return join(STORE_DIR, `${MAIN_AGENT_AVATAR_NAME}${ext || '.png'}`)
}
