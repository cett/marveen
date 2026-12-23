// Functional test for ensureKanbanProgressSection() (S4b): the generated rule for the kanban phase and percent reaches
// an existing CLAUDE.md exactly once, replaces only its own block, leaves a hand-written heading alone, writes nothing
// when the text is already current, and creates no file where there is none. The main agent's root CLAUDE.md gets it too.
// Same mocks as checkpoint-section.test.ts: everything under a temp directory.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'

// vi.hoisted runs before the mock factories below, which read this directory when the modules are imported.
const { tmpRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { join: joinPath } = await import('node:path')
  const { tmpdir } = await import('node:os')
  return { tmpRoot: mkdtempSync(joinPath(tmpdir(), 'marveen-kanban-progress-test-')) }
})

vi.mock('../paths.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../paths.js')>()), STORE_DIR: tmpRoot }))
vi.mock('../config.js', () => ({
  PROJECT_ROOT: tmpRoot,
  STORE_DIR: tmpRoot,
  SCRIPTS_DIR: tmpRoot,
  OWNER_NAME: 'TestOwner',
  MAIN_AGENT_ID: 'agent-main',
  BOT_NAME: 'agent-main',
  CHANNEL_PROVIDER: 'telegram',
  WEB_PORT: 3420,
  OWNER_DRIVE_FOLDER: '',
  DASHBOARD_PUBLIC_URL: '',
  APP_TZ: 'Europe/Budapest',
}))
vi.mock('../web/agent-config.js', () => ({
  agentDir: (name: string) => join(tmpRoot, 'agents', name),
  agentConfigRoot: () => join(tmpRoot, 'agents'),
  listAgentNames: () => [],
  readAgentCapabilities: () => [],
}))
vi.mock('../web/atomic-write.js', () => ({
  atomicWriteFileSync: vi.fn((path: string, content: string) => writeFileSync(path, content, 'utf-8')),
}))

import { ensureKanbanProgressSection, buildKanbanProgressBody } from '../web/agent-scaffold-templates.js'
import { atomicWriteFileSync } from '../web/atomic-write.js'

const BEGIN = '<!-- BEGIN GENERATED: kanban-progress (auto-generated, do not edit by hand) -->'
const END = '<!-- END GENERATED: kanban-progress -->'
const HEADING = '## Kanban fázis és haladás'

let seq = 0
/** A fresh agent directory with a CLAUDE.md holding `text`; returns the file path. */
function agentWith(text: string | null): string {
  seq += 1
  const dir = join(tmpRoot, 'agents', `agent-k${seq}`)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'CLAUDE.md')
  if (text !== null) writeFileSync(path, text, 'utf-8')
  return path
}
const agentName = (path: string) => path.split('/').slice(-2)[0]
const count = (s: string, needle: string) => s.split(needle).length - 1

beforeEach(() => {
  vi.mocked(atomicWriteFileSync).mockClear()
})

describe('ensureKanbanProgressSection', () => {
  it('creates no CLAUDE.md where there is none', () => {
    const path = join(tmpRoot, 'agents', 'agent-none', 'CLAUDE.md')
    ensureKanbanProgressSection('agent-none')
    expect(existsSync(path)).toBe(false)
    expect(atomicWriteFileSync).not.toHaveBeenCalled()
  })

  it('appends the block once to an existing file, keeps the text before it, and writes nothing the second time', () => {
    const path = agentWith('# Agent\n\nHand-written rules.\n')
    ensureKanbanProgressSection(agentName(path))
    const first = readFileSync(path, 'utf-8')
    expect(first.startsWith('# Agent\n\nHand-written rules.')).toBe(true)
    expect(count(first, HEADING)).toBe(1)
    expect(first).toContain(BEGIN)
    expect(first).toContain(END)
    expect(first).toContain('A CI és merge alkártyát agent-main vezeti.')
    expect(first).toContain('`kanban-progress` skill')
    expect(atomicWriteFileSync).toHaveBeenCalledTimes(1)

    vi.mocked(atomicWriteFileSync).mockClear()
    ensureKanbanProgressSection(agentName(path))
    expect(readFileSync(path, 'utf-8')).toBe(first)
    expect(atomicWriteFileSync).not.toHaveBeenCalled()
  })

  it('replaces only its own block when an older one is there, and leaves the text around it as it was', () => {
    const old = `${BEGIN}\n${HEADING}\n- an older line\n${END}`
    const path = agentWith(`Intro.\n\n${old}\n\nOutro, hand-written.\n`)
    ensureKanbanProgressSection(agentName(path))
    const text = readFileSync(path, 'utf-8')
    expect(text.startsWith('Intro.\n\n')).toBe(true)
    expect(text.endsWith('\n\nOutro, hand-written.\n')).toBe(true)
    expect(text).not.toContain('an older line')
    expect(count(text, BEGIN)).toBe(1)
    expect(count(text, HEADING)).toBe(1)
  })

  it('leaves a hand-written heading without markers alone: no second copy, no write', () => {
    const handWritten = `${HEADING}\n\nMy own text about the board.\n`
    const path = agentWith(handWritten)
    ensureKanbanProgressSection(agentName(path))
    expect(readFileSync(path, 'utf-8')).toBe(handWritten)
    expect(atomicWriteFileSync).not.toHaveBeenCalled()
  })

  it('writes the root CLAUDE.md of the main agent', () => {
    const root = join(tmpRoot, 'CLAUDE.md')
    writeFileSync(root, '# Main\n', 'utf-8')
    ensureKanbanProgressSection('agent-main')
    const text = readFileSync(root, 'utf-8')
    expect(text.startsWith('# Main\n')).toBe(true)
    expect(count(text, HEADING)).toBe(1)
  })

  it('the body names the coordinator it is given and carries the three rules', () => {
    const body = buildKanbanProgressBody('coord-x')
    expect(body.split('\n')[0]).toBe(HEADING)
    expect(body).toContain('A CI és merge alkártyát coord-x vezeti.')
    expect(body).toContain('kb. 25 / 50 / 75')
    expect(body).toContain('az `in_progress` állapotba tett kártya felébreszti a felelőst')
    expect(body).not.toContain(String.fromCharCode(0x2014)) // no em dash in generated text
  })
})

// The two places that write the rule (PR 1027 review: removing either call survived every test). The writer is tested
// above; these pin that the startup and the agent spawn still call it, so a rule removed there is caught.
describe('ensureKanbanProgressSection is called where the rule must reach CLAUDE.md', () => {
  const REPO = join(__dirname, '..', '..')
  const webSrc = readFileSync(join(REPO, 'src', 'web.ts'), 'utf-8')
  const spawnSrc = readFileSync(join(REPO, 'src', 'web', 'agent-process-spawn.ts'), 'utf-8')

  it('the startup calls it for the main agent, inside the live-instance (not webOnly) block', () => {
    const call = webSrc.indexOf('ensureKanbanProgressSection(MAIN_AGENT_ID)')
    expect(call).toBeGreaterThan(-1)
    // the nearest live-instance block opened above the call, and its closing brace below it
    const start = webSrc.lastIndexOf('if (!webOnly) {', call)
    const end = webSrc.indexOf('\n  }\n', call)
    expect(start).toBeGreaterThan(-1)
    expect(webSrc.slice(start, call)).not.toContain('\n  }\n')
    expect(call).toBeLessThan(end)
  })

  it('the agent spawn calls it for every agent it starts', () => {
    expect(spawnSrc).toContain('\n    ensureKanbanProgressSection(name)\n')
  })
})
