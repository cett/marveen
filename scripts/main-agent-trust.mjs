#!/usr/bin/env node
// Pre-accept the folder-trust question of the MAIN channels session for the install dir, in the config root that session
// boots from. Sub-agents and workers get this when they are launched; without it a fresh install parks its main session on
// "Trust this folder?", whose default answer quits. Only the folder trust is written: no import consent.
//
// Dynamic import from the compiled dist, like main-agent-isolated-config.mjs: one implementation of the write.
//
// Usage: node scripts/main-agent-trust.mjs <config root>/.claude.json <project dir>
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const [dotClaudePath, projectDir] = process.argv.slice(2)
if (!dotClaudePath || !projectDir) {
  console.error('usage: main-agent-trust.mjs <.claude.json> <project dir>')
  process.exit(2)
}

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const { stampProjectTrustForDir } = await import(join(projectRoot, 'dist', 'web', 'agent-process-config.js'))
stampProjectTrustForDir(dotClaudePath, projectDir, { externalImports: false })
