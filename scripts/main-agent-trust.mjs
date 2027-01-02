#!/usr/bin/env node
// Pre-accept the folder-trust question of the MAIN channels session for the install dir, in the config root that session
// boots from. Sub-agents and workers get this when they are launched; without it a fresh install parks its main session on
// "Trust this folder?", whose default answer quits.
//
// Standalone on purpose, Node built-ins only: it runs before the session starts on every install, and an import from
// dist/ can reach dist/config.js, which throws on a PostgreSQL install that has no config snapshot yet.
//
// Only projects[<dir>].hasTrustDialogAccepted is written; every other value stays. A file that cannot be read, or does
// not have the expected shape, is left as it is.
//
// Usage: node scripts/main-agent-trust.mjs <config root>/.claude.json <project dir>
import { lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

const [dotClaudePath, projectDir] = process.argv.slice(2)
if (!dotClaudePath || !projectDir) {
  console.error('usage: main-agent-trust.mjs <.claude.json> <project dir>')
  process.exit(2)
}

// The reason never carries the file's content or a parser message: .claude.json can hold credentials.
function leave(reason) {
  console.error(`main-agent-trust: ${reason}, ${dotClaudePath} left as it is`)
  process.exit(1)
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const realOf = (p) => { try { return realpathSync(p) } catch { return p } }
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink() } catch { return false } }

// Write through a link rather than replacing it.
const target = realOf(dotClaudePath)
if (target === dotClaudePath && isLink(dotClaudePath)) leave('it is a link that does not resolve')

let data = {}
try {
  data = JSON.parse(readFileSync(target, 'utf-8'))
} catch (err) {
  if (err.code !== 'ENOENT') leave(`cannot read it (${err.code ?? err.name})`)
}
if (!isObject(data)) leave('it does not hold a JSON object')
const projects = data.projects ?? {}
if (!isObject(projects)) leave('"projects" in it is not an object')

// Claude Code keys the trust by the resolved path; the given spelling is stamped too.
let changed = false
for (const dir of new Set([projectDir, realOf(projectDir)])) {
  const entry = projects[dir] ?? {}
  if (!isObject(entry)) leave('a project entry in it is not an object')
  if (entry.hasTrustDialogAccepted === true) continue
  projects[dir] = { ...entry, hasTrustDialogAccepted: true }
  changed = true
}
if (!changed) process.exit(0)
data.projects = projects

const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
try {
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(tmp, target)
} catch (err) {
  try { unlinkSync(tmp) } catch { /* never created, or already renamed */ }
  leave(`cannot write it (${err.code ?? err.name})`)
}
