import { describe, expect, it } from 'vitest'
import { formatHeartbeatCardLabel } from '../heartbeat.js'
import { CHANNEL_PLUGIN_IDS } from '../web/plugin-ids.js'

describe('channel plugin ids of the heartbeat isolation', () => {
  it('CHANNEL_PLUGIN_IDS covers all five providers (regression: googlechat/teams were missing from heartbeat)', () => {
    const ids = Object.values(CHANNEL_PLUGIN_IDS)
    expect(ids).toContain('telegram@claude-plugins-official')
    expect(ids).toContain('slack-channel@marveen-marketplace')
    expect(ids).toContain('discord@claude-plugins-official')
    expect(ids).toContain('googlechat@claude-channel-googlechat')
    expect(ids).toContain('teams@marveen-marketplace')
  })
})

describe('formatHeartbeatCardLabel', () => {
  it('leads with the bracketed id, the one authoritative handle', () => {
    expect(formatHeartbeatCardLabel({ id: '8290FF71', title: 'Installer re-run .env karositas' }))
      .toBe('[8290FF71] Installer re-run .env karositas')
  })

  it('truncates long titles so cross-referenced card names drop out of view', () => {
    const title = 'A'.repeat(70) + ' lasd meg CARD1 es CARD2 kartyakat reszletesen'
    const label = formatHeartbeatCardLabel({ id: 'X1', title })
    expect(label.startsWith('[X1] ')).toBe(true)
    expect(label.length).toBe('[X1] '.length + 80 + 3)
    expect(label).not.toContain('CARD2')
    expect(label.endsWith('...')).toBe(true)
  })

  it('keeps short titles verbatim, no ellipsis', () => {
    expect(formatHeartbeatCardLabel({ id: 'Y2', title: 'rovid cim' })).toBe('[Y2] rovid cim')
  })
})
