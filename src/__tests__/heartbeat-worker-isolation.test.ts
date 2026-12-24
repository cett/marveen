import { describe, expect, it } from 'vitest'
import { formatHeartbeatCardLabel } from '../heartbeat.js'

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
