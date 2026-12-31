// Keeps the service logs of this install under a size cap: run hourly by the seeded `log-rotate` command task, or by
// hand. What it does and how to restore an archive: docs/log-rotation.md. The logic is in lib/log-rotate.ts.
//
// Usage: tsx scripts/log-rotate.ts (--agent-id <id> | --file <path>...) [--max-bytes <n>] [--keep <n>]
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { runLogRotate } from './lib/log-rotate.js'

process.exitCode = runLogRotate(
  process.argv.slice(2),
  { root: fileURLToPath(new URL('..', import.meta.url)), home: homedir() },
  { out: line => console.log(line), err: line => console.error(line) },
)
