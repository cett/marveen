// The admin role is accepted only for a global account (SQLite run of the shared cells), and web.ts applies the rule
// before the RBAC gate.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { useTestDb } from './helpers/with-test-db.js'
import { adminGlobalCells } from './helpers/admin-global-cells.js'

useTestDb()
adminGlobalCells()

// Source-level on purpose: booting startWebServer() writes the dashboard token and dirs.
describe('web.ts wiring', () => {
  const src = readFileSync(join(__dirname, '..', 'web.ts'), 'utf-8')
  const at = (needle: string): number => src.indexOf(needle)

  it('refuses once, after the blank-tenant refusal and before the RBAC gate and the route', () => {
    const call = 'if (answerScopedAdminRefusal(auth, path, method, res)) return'
    expect(src.split(call)).toHaveLength(2)
    expect(at(call)).toBeGreaterThan(at('if (answerInvalidTenantToken(auth, path, method, res)) return'))
    expect(at(call)).toBeLessThan(at('runRbacGate(auth, method, path, res, getRbacMode())'))
    expect(at(call)).toBeLessThan(at('dispatcher.dispatch(routeCtx)'))
  })
})
