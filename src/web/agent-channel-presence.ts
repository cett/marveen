// The one rule for "this agent has a channel": the launch (agent-process-spawn.ts, which decides --continue and the
// channel setup) and the agent API (agents-helpers.ts, which the dashboard reads) both ask here, so they cannot
// disagree. Presence only: the token value is read to test it and is never returned.

import { join } from 'node:path'
import { channelStateDir, readChannelToken } from '../channel-provider.js'
import type { ChannelProviderType } from '../channel-provider.js'
import { agentDir } from './agent-config.js'
import { resolveAgentProvider } from './agent-process-config.js'
import { parseTelegramToken } from './telegram.js'

export interface AgentChannelPresence {
  provider: ChannelProviderType
  /** A token for the agent's own provider is configured (the launch's `token` check). */
  tokenPresent: boolean
  /** The launch's `hasChannel`: tokenPresent, or for a Telegram agent the legacy Telegram token. */
  hasChannel: boolean
}

export function resolveAgentChannelPresence(name: string): AgentChannelPresence {
  const provider = resolveAgentProvider(name)
  const channelDir = channelStateDir(provider, agentDir(name))
  const tokenPresent = !!readChannelToken(provider, join(channelDir, '.env'))
  // Backward compat: try legacy Telegram token if provider-aware lookup misses
  const hasChannel = tokenPresent || (provider === 'telegram' && !!parseTelegramToken(name))
  return { provider, tokenPresent, hasChannel }
}
