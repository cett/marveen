// The channel presence rule shared by the launch and the agent API: the agent's own provider decides which token is
// read, a Telegram agent may fall back to the legacy Telegram token, and no token value leaves the function.

import { describe, it, expect, vi, beforeEach } from 'vitest'

const tokens: Record<string, string | null> = {}
const legacy: { token: string | null } = { token: null }
let provider = 'telegram'

vi.mock('../channel-provider.js', () => ({
  channelStateDir: (_p: string, dir: string) => `${dir}/channels`,
  readChannelToken: (p: string) => tokens[p] ?? null,
}))
vi.mock('../web/agent-config.js', () => ({
  agentDir: (name: string) => `/agents/${name}`,
}))
vi.mock('../web/agent-process-config.js', () => ({
  resolveAgentProvider: () => provider,
}))
vi.mock('../web/telegram.js', () => ({
  parseTelegramToken: () => legacy.token,
}))

import { resolveAgentChannelPresence } from '../web/agent-channel-presence.js'

beforeEach(() => {
  for (const k of Object.keys(tokens)) delete tokens[k]
  legacy.token = null
  provider = 'telegram'
})

describe('resolveAgentChannelPresence', () => {
  for (const p of ['telegram', 'slack', 'discord', 'teams', 'googlechat']) {
    it(`${p} agent with its own ${p} token has a channel`, () => {
      provider = p
      tokens[p] = 'token-value'
      const r = resolveAgentChannelPresence('agent-a')
      expect(r).toEqual({ provider: p, tokenPresent: true, hasChannel: true })
    })
  }

  it('an agent with no token of any provider has no channel', () => {
    provider = 'slack'
    expect(resolveAgentChannelPresence('agent-a')).toEqual({ provider: 'slack', tokenPresent: false, hasChannel: false })
  })

  it('the lookup uses the agent own provider: a telegram token does not give a slack agent a channel', () => {
    provider = 'slack'
    tokens.telegram = 'token-value'
    expect(resolveAgentChannelPresence('agent-a').hasChannel).toBe(false)
  })

  it('a telegram agent with only the legacy telegram token has a channel', () => {
    provider = 'telegram'
    legacy.token = 'legacy-value'
    expect(resolveAgentChannelPresence('agent-a')).toEqual({ provider: 'telegram', tokenPresent: false, hasChannel: true })
  })

  it('the legacy telegram token does not count for a non-telegram agent', () => {
    provider = 'discord'
    legacy.token = 'legacy-value'
    expect(resolveAgentChannelPresence('agent-a').hasChannel).toBe(false)
  })

  it('never returns the token value', () => {
    provider = 'telegram'
    tokens.telegram = 'SECRET-TOKEN-VALUE'
    expect(JSON.stringify(resolveAgentChannelPresence('agent-a'))).not.toContain('SECRET-TOKEN-VALUE')
  })
})
