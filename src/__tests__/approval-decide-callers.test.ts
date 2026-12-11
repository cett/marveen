import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

// decideApprovalInTenant takes a tenant chosen by its caller and runs the decision UPDATE in the job's system context, so it
// is exported for the PG cell that pins the tenant filter in its SQL, and for nothing else. The ONLY production caller is
// resolveApproval (src/db/vault.ts), inside the approvalDecide job, which derives the tenant from the ambient db context.
// A route, a handler or a new module that imports it could decide an approval of any tenant it names: this cell fails then.

const SRC = join(__dirname, '..')
const NAME = 'decideApprovalInTenant'

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue
      sourceFiles(full, out)
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

describe('decideApprovalInTenant is called by resolveApproval and by nothing else', () => {
  const files = sourceFiles(SRC)

  it('the walk sees the production tree (guard against a vacuous pass)', () => {
    expect(files.length).toBeGreaterThan(200)
    expect(files.some((f) => relative(SRC, f) === 'db/vault.ts')).toBe(true)
  })

  it('no non-test file under src other than src/db/vault.ts mentions it', () => {
    const users = files.filter((f) => readFileSync(f, 'utf-8').includes(NAME)).map((f) => relative(SRC, f))
    expect(users).toEqual(['db/vault.ts'])
  })

  it('inside src/db/vault.ts it is defined once and called once, from resolveApproval', () => {
    const src = readFileSync(join(SRC, 'db', 'vault.ts'), 'utf-8')
    const calls = [...src.matchAll(new RegExp(`${NAME}\\(`, 'g'))].map((m) => m.index!)
    const def = src.indexOf(`export async function ${NAME}(`)
    expect(def).toBeGreaterThan(0)
    const callSites = calls.filter((i) => i !== def + 'export async function '.length)
    expect(callSites).toHaveLength(1)
    const resolveStart = src.indexOf('export async function resolveApproval(')
    expect(resolveStart).toBeGreaterThan(def)
    const resolveBody = src.slice(resolveStart, src.indexOf('\n}\n', resolveStart))
    expect(resolveBody).toContain(`return ${NAME}(`)
    expect(resolveBody).toContain('D2_JOBS.approvalDecide')
  })

  it('the docstring names who may call it', () => {
    const src = readFileSync(join(SRC, 'db', 'vault.ts'), 'utf-8')
    const doc = src.slice(src.lastIndexOf('/**', src.indexOf(`export async function ${NAME}(`)), src.indexOf(`export async function ${NAME}(`))
    expect(doc).toContain('WHO MAY CALL IT')
    expect(doc).toContain('resolveApproval')
    expect(doc).toContain('approvalDecide')
  })
})
