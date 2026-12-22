// For route tests that fake the database barrel (`../db.js`): the home-tenant module reads the database underneath that
// barrel, so it is faked with it. Every agent is unshared and owned by the default tenant, so a row of that tenant may
// have its file generated; the real lookups have their own tests (skill-home.test.ts and the PostgreSQL cells).
import { vi } from 'vitest'

export function fakeSkillHome(): Record<string, unknown> {
  return {
    resolveSkillHomeTenant: vi.fn(async () => 'default'),
    splitByHomeTenant: vi.fn(async (rows: unknown[]) => ({ home: [...rows], foreign: [] })),
    mayGenerateCanonicalFile: vi.fn(async () => true),
    resolveNewSkillRowTenant: vi.fn(async (id: string) => (id.startsWith('agent/') ? 'default' : 'fleet')),
    skillRowExistsAnywhere: vi.fn(async () => false),
  }
}
