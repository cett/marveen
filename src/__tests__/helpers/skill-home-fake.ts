// For route tests that fake the database barrel (`../db.js`): the home-tenant module reads the database underneath that
// barrel, so it is faked with it. Every agent is unshared and owned by the default tenant, so a row of that tenant may
// have its file generated; the real lookups have their own tests (skill-home.test.ts and the PostgreSQL cells).
import { vi } from 'vitest'

export function fakeSkillHome(): Record<string, unknown> {
  return {
    resolveSkillHomeTenant: vi.fn().mockResolvedValue('default'),
    splitByHomeTenant: vi.fn((rows: unknown[]) => Promise.resolve({ home: [...rows], foreign: [] })),
    mayGenerateCanonicalFile: vi.fn().mockResolvedValue(true),
    resolveNewSkillRowTenant: vi.fn((id: string) => Promise.resolve(id.startsWith('agent/') ? 'default' : 'fleet')),
    skillRowExistsAnywhere: vi.fn().mockResolvedValue(false),
  }
}
