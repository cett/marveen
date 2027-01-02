// Was the main agent started without its channel? The same rule as scripts/channel-token.sh (sourced by channels.sh and the
// installers): only a first install that ended without a bot token (marker store/.no-channel) and still has none runs with
// no channel plugin, so there is no plugin whose absence could be repaired.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TOKEN_KEYS: Record<string, { key: string; stateEnv: string }> = {
  telegram: { key: 'TELEGRAM_BOT_TOKEN', stateEnv: 'TELEGRAM_STATE_DIR' },
  discord: { key: 'DISCORD_BOT_TOKEN', stateEnv: 'DISCORD_STATE_DIR' },
  slack: { key: 'SLACK_BOT_TOKEN', stateEnv: 'SLACK_STATE_DIR' },
}

export interface MainChannelTokenInput {
  provider: string
  installDir: string
  home?: string
  env?: Record<string, string | undefined>
}

function read(path: string): string {
  try { return readFileSync(path, 'utf-8') } catch { return '' }
}

/** True when a non-empty token line exists, or when the provider pairs without one. The value is never returned. */
/** The plugins' state dir overrides, each read by its name (the config reference lists what is read). */
function stateDirEnv(): Record<string, string | undefined> {
  return {
    TELEGRAM_STATE_DIR: process.env.TELEGRAM_STATE_DIR,
    DISCORD_STATE_DIR: process.env.DISCORD_STATE_DIR,
    SLACK_STATE_DIR: process.env.SLACK_STATE_DIR,
  }
}

export function mainChannelTokenPresent({ provider, installDir, home = homedir(), env = stateDirEnv() }: MainChannelTokenInput): boolean {
  const spec = TOKEN_KEYS[provider]
  if (!spec) return true
  const line = new RegExp(`^[ \\t]*(export[ \\t]+)?${spec.key}=["']?[^"'\\s]`, 'm')
  const stateDir = env[spec.stateEnv]
  return [
    ...(stateDir ? [join(stateDir, '.env')] : []),
    join(home, '.claude', 'channels', provider, '.env'),
    join(installDir, '.claude', 'channels', provider, '.env'),
    join(installDir, '.env'),
  ].some((path) => line.test(read(path)))
}

/** main_channel_dropped of the shell rule, without its marker removal: channels.sh owns the marker. */
export function mainChannelDropped(input: MainChannelTokenInput): boolean {
  return existsSync(join(input.installDir, 'store', '.no-channel')) && !mainChannelTokenPresent(input)
}
