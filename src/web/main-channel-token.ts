// Does the main agent have a channel at all? The same rule as scripts/channel-token.sh (sourced by channels.sh and the
// installers): without a bot token channels.sh starts the main session with no channel plugin, so there is no plugin whose
// absence could be repaired.
import { readFileSync } from 'node:fs'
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
export function mainChannelTokenPresent({ provider, installDir, home = homedir(), env = process.env }: MainChannelTokenInput): boolean {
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
