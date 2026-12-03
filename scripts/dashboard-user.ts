#!/usr/bin/env tsx
// Dashboard browser-login user administration (break-glass + scripting).
//
//   npm run dashboard-user -- add <username> [--password-stdin]
//   npm run dashboard-user -- reset-password <username> [--password-stdin]
//   npm run dashboard-user -- list
//   npm run dashboard-user -- remove <username>
//   npm run dashboard-user -- sessions:clear [<username>]
//   npm run dashboard-user -- security:reset
//
// THIS IS THE BREAK-GLASS PATH: it reaches the database of this install directly (SQLite, or PostgreSQL when MARVEEN_PG_URL
// is set), with no HTTP and no auth gate, so it works even when the web login is misconfigured or unreachable. The operator
// can always run commands on the machine hosting the install, so "I can run this CLI" is the root credential -- when it is run
// by the owner. Run inside an agent session, the mutating verbs (add, reset-password, remove, sessions:clear, security:reset) are
// refused: exit 77, one stderr line, one audit row with the verb only. list is never refused; an owner terminal is unchanged.
// Two signals, refused on either (src/agent-session-guard.ts): the environment marker MARVEEN_AGENT_SESSION that the spawner sets
// on every agent session, and an ancestor that is the pane process of an agent session (a tmux session named agent-*, *-worker,
// *-worker-fast or *-channels). MARVEEN_AGENT_ID is deliberately NOT a signal: no spawner sets it, a measured agent shell does not
// carry it, and an owner shell may carry it for scripts, so it would refuse the owner. Named residuals: an agent that scrubs its
// environment and detaches its process (a double fork) is not detected; an owner who runs this in an agent's tmux pane is refused,
// by design: the owner opens a normal terminal.
//
// security:reset is the panic lever: it revokes EVERY device key and clears EVERY browser session in one step (future
// login-enforcement toggles will be cleared here too). Passwords and users are untouched; the bearer token keeps working.
// See docs/user-guide/en/18-profile.md ("Authentication recovery").
//
// This file is a thin entry: the body (the commands, the boot, the system job, the exit code) is src/dashboard-user/cli.ts.
// The config snapshot is loaded first, before the body is imported, because config.ts reads it at import on PostgreSQL.
// Passwords are read interactively (twice, muted) or from stdin with --password-stdin for automation.
import './lib/log-to-stderr.js'
import { ensureConfigSnapshot } from '../src/config-bootstrap.js'
import { exitUnlessPgOnlyCliEntryAllowed } from '../src/db/pg/cli-entry.js'

// PostgreSQL-only build: with no URL the refusal comes BEFORE the body (and so config.ts) is imported, so nothing is opened.
exitUnlessPgOnlyCliEntryAllowed('dashboard-user')
try {
  await ensureConfigSnapshot()
} catch (err) {
  // a failed snapshot load is a failed run: one line on stderr, exit 1, no stack for the operator
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}
const { runDashboardUserCli } = await import('../src/dashboard-user/cli.js')
process.exit(await runDashboardUserCli(process.argv.slice(2)))
