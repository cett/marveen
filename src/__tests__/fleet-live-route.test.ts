// GET /api/fleet-live on SQLite: roles and tenant narrowing (shared cells, helpers/fleet-live-cells.ts).
import { vi } from 'vitest'

vi.mock('../web/agent-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../web/agent-config.js')>()
  return {
    ...actual,
    listAgentNames: () => ['agent-a', 'agent-b', 'agent-f', 'agent-s'],
    readAgentDisplayName: (name: string) => name,
  }
})

import { useTestDb } from './helpers/with-test-db.js'
import { fleetLiveCells } from './helpers/fleet-live-cells.js'

useTestDb()
fleetLiveCells()
