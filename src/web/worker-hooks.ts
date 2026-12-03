// The PreToolUse gate hooks of the background worker sessions (the slow and the fast worker and every other worker
// ensureWorkerCwd builds).
//
// Why: a worker runs the heartbeat, memory digest, schedule, scaffold and llm-breakdown prompts with Bash and bypass
// permissions on, and its settings file (CLAUDE_CONFIG_DIR = <worker home>/.claude-config) used to carry no PreToolUse
// hook at all, so none of the governance gates ran there. This module is the one place that decides which gate entries a
// worker settings object carries. It is pure (it edits the settings object it is given and does no I/O of its own);
// ensureWorkerCwd (agent-worker.ts) reads the file, calls applyWorkerGateHooks and writes it back on EVERY call, so a
// restart of the dashboard or of the worker re-writes the entries and a stale one is replaced.
//
// The gate set is the agents' PreToolUse gate set: GATE_HOOK_SCRIPTS (agent-scaffold-hooks.ts) is the one list. Ten
// scripts own a PreToolUse entry; outgoing-copy-gate.py has none, it runs in-process inside email-approval-gate.py (the
// project instructions say the same), so it is covered by the email-approval entry. Every entry carries onFailure
// "block" (GATE_ON_FAILURE): a gate that times out, does not start or exits with anything but 0 or 2 denies the call.
//
// FAIL DIRECTION (the reason for the shape of this file): on a real install a gate script that is missing on disk is a
// BLOCK, never a pass. The entry is written whether or not the script file exists, the hook then fails to start and
// onFailure "block" denies the tool call, loudly. Nothing here wraps a command in a file test ("[ -f script ]"): a
// wrapper that skips a missing script would make the gate fail open, which is not allowed on a gate entry. The only
// case that writes NO entry is a temporary or worktree root (shouldRegisterHooks): the script paths would point into a
// folder that vanishes, and an instance like that does not own the worker's settings. It logs one warning line and
// leaves the file's hooks as they are.
//
// What this module never touches: the Artifact PostToolUse entry, any other non-gate hook (the entries of other events
// and the non-gate PreToolUse entries stay byte for byte), and every key outside "hooks" except the ones that switch hooks
// off (HOOK_DISABLING_SETTINGS_KEYS: deleted on every call, whatever the registration decision).
//
// OPEN LIMIT (measured, not fixed here): nothing stops the worker itself from writing such a key into its own settings
// file at run time. The gate that protects settings files from a sub-agent write (self-pace-gate.mjs) covers only
// agents/<name>/{.claude,.claude-config} and the install's .claude, not a worker home (~/.<id>-worker[-fast]/.claude-config),
// and teaching it the worker homes is a change to that gate, not to this file. The deletion above runs on every
// ensureWorkerCwd call (a restart), and gate-onfailure-check.py fails a worker file that carries such a key.
import { join } from 'node:path'
import { SCRIPTS_DIR } from '../config.js'
import { logger } from '../logger.js'
import {
  GATE_HOOK_SCRIPTS,
  GATE_ON_FAILURE,
  TENANT_SKILL_GATE_MATCHER,
  authAdminGateCommand,
  destructiveGateCommand,
  hookCommand,
  isGateHookCommand,
  shellRescanGuardCommand,
  tenantHookCommand,
} from './agent-scaffold-hooks.js'
import { shouldRegisterHooks, type HookRegistrationDecision } from './hook-registration-guard.js'

type CommandHook = { type?: string; command?: string; timeout?: number; onFailure?: string; [k: string]: unknown }
type HookGroup = { matcher?: string; hooks?: CommandHook[]; [k: string]: unknown }

/** The gate scripts that run inside another gate's process and so own no PreToolUse entry. */
export const IN_PROCESS_GATE_SCRIPTS: readonly string[] = ['outgoing-copy-gate.py']

/** The gate scripts a worker settings file must carry an entry for: GATE_HOOK_SCRIPTS without the in-process ones. */
export const WORKER_GATE_ENTRY_SCRIPTS: readonly string[] = GATE_HOOK_SCRIPTS.filter((s) => !IN_PROCESS_GATE_SCRIPTS.includes(s))

// The harness timeout of every gate entry (seconds). The gates finish well under it, the perl alarm below is 8 s.
const GATE_TIMEOUT_S = 10

/**
 * The command of the two gates that wrap python3 in a perl alarm and turn any rc other than 0 or 2 into a deny. The text
 * is the one of the tracked project settings (.claude/settings.json) with the portable $CLAUDE_PROJECT_DIR replaced by the
 * install's absolute scripts directory: a worker's cwd is not the project, so the portable form would not resolve. A test
 * compares the two byte for byte.
 */
export function perlGuardedGateCommand(scriptPath: string): string {
  const name = (scriptPath.split('/').pop() ?? scriptPath).replace(/\.py$/, '')
  const miss = (what: string) => `command -v ${what} >/dev/null 2>&1 || { echo '${name}: ${what} not found -- DENY' >&2; exit 2; }; `
  return (
    miss('python3') +
    miss('perl') +
    `perl -e 'alarm 8; exec(@ARGV); exit 2' python3 "${scriptPath}"; rc=$?; ` +
    `if [ $rc != 0 ] && [ $rc != 2 ]; then echo "${name}: hiba rc=$rc -- DENY" >&2; rc=2; fi; exit $rc`
  )
}

interface GateSpec {
  script: string
  /** Directory of the script under SCRIPTS_DIR. */
  dir: string[]
  matcher: string
  command: (scriptPath: string) => string
}

// One row per gate entry, in the order of GATE_HOOK_SCRIPTS. The matchers and command builders are the ones of the
// injectors in agent-scaffold-hooks.ts and of the tracked project settings; worker-hooks.test.ts compares every row with
// the entry the real injector (or the tracked file) produces, so the two cannot drift apart unnoticed.
const GATE_SPECS: readonly GateSpec[] = [
  { script: 'email-send-gate.mjs', dir: ['scripts'], matcher: 'Bash|send_email', command: hookCommand },
  {
    script: 'self-pace-gate.mjs',
    dir: ['scripts'],
    matcher: 'ScheduleWakeup|CronCreate|CronDelete|CronList|RemoteTrigger|Bash|Write|Edit|MultiEdit|NotebookEdit',
    command: hookCommand,
  },
  { script: 'egress-gate.mjs', dir: ['scripts', 'hooks'], matcher: 'WebFetch', command: hookCommand },
  { script: 'bash-egress-parser.mjs', dir: ['scripts', 'hooks'], matcher: 'Bash', command: hookCommand },
  { script: 'destructive-gate.py', dir: ['scripts', 'hooks'], matcher: 'Bash', command: destructiveGateCommand },
  { script: 'auth-admin-gate.py', dir: ['scripts', 'hooks'], matcher: 'Bash', command: authAdminGateCommand },
  { script: 'secret-read-gate.py', dir: ['scripts', 'hooks'], matcher: '*', command: perlGuardedGateCommand },
  { script: 'email-approval-gate.py', dir: ['scripts', 'hooks'], matcher: '*', command: perlGuardedGateCommand },
  { script: 'tenant-skill-gate.py', dir: ['scripts', 'hooks'], matcher: TENANT_SKILL_GATE_MATCHER, command: tenantHookCommand },
  { script: 'shell-rescan-guard.py', dir: ['scripts', 'hooks'], matcher: 'Bash', command: shellRescanGuardCommand },
]

/** The PreToolUse entries a worker gets, for the given scripts directory (default: this install's). Pure. */
export function workerGateEntries(scriptsDir: string = SCRIPTS_DIR): HookGroup[] {
  return GATE_SPECS.map((spec) => ({
    matcher: spec.matcher,
    hooks: [{ type: 'command', command: spec.command(join(scriptsDir, ...spec.dir, spec.script)), timeout: GATE_TIMEOUT_S, onFailure: GATE_ON_FAILURE }],
  }))
}

/**
 * The top-level settings keys that switch hooks off, and so must never survive in a worker settings file (the worker runs with
 * bypass permissions: its PreToolUse gate entries are its only gate). Named by reading the binary of claude 2.1.332, not from
 * memory:
 *   - disableAllHooks: "All hooks are switched off in your user settings or --settings file (disableAllHooks)". The
 *     worker's settings.json is its user settings (CLAUDE_CONFIG_DIR), so this one is honoured from the file.
 *   - allowManagedHooksOnly: restricts the session to the hooks of the managed (organisation) policy, so the entries of this
 *     file would not run. The binary treats it as a managed-policy key; whether it takes effect from a user file is NOT
 *     proven (no worker was run), it is removed as well because dropping it can never weaken a gate.
 * Looked at and NOT settings keys: settingsHooksOff and hooksDisabled (internal session options and bits), safeMode and
 * bareMode (the --safe-mode and --bare command line modes; the worker launch command uses neither), and the environment
 * variable CLAUDE_CODE_PERSONAL_HOOKS_OFF (the binary reads it before the settings env block and unsets it after the
 * snapshot, so the env block of the file is not a way to set it; not run live either). A new claude release may add a key:
 * re-read the binary when the minimum version of gate-onfailure-check.py is raised.
 * The same list is in scripts/gate-onfailure-check.py; a test keeps the two equal.
 */
export const HOOK_DISABLING_SETTINGS_KEYS: readonly string[] = ['disableAllHooks', 'allowManagedHooksOnly']

export interface WorkerHooksResult {
  /** false: the root is temporary or a worktree, no entry was written. */
  registered: boolean
  reason?: string
  /** The hook-disabling top-level keys that were found in the settings object and deleted (any value, also false). */
  removedKeys: string[]
}

export interface WorkerHooksOptions {
  /** The scripts directory the entries point into. Default SCRIPTS_DIR. */
  scriptsDir?: string
  /** The registration decision. Default: shouldRegisterHooks on the scripts directory. */
  decision?: HookRegistrationDecision
  /** The label of the worker in the warning line. */
  label?: string
}

function isGroup(v: unknown): v is HookGroup {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

// A PreToolUse group is OURS to replace when any of its commands names a gate script: it is the gate entry itself, a stale
// copy of it (an older command form, another install path) or a duplicate. Everything else is kept untouched.
function isGateGroup(group: unknown): boolean {
  if (!isGroup(group) || !Array.isArray(group.hooks)) return false
  return group.hooks.some((h) => !!h && typeof h.command === 'string' && isGateHookCommand(h.command))
}

/**
 * Put the gate entries into a worker settings object (mutates it, returns the decision). Idempotent: a second call on its
 * own output changes nothing. The previous gate entries (stale form, wrong path, no onFailure, duplicates, an unsafe one)
 * are dropped first and the full current set is appended after the entries that are not gates, so the order is the same on
 * every call. A temporary or worktree root writes nothing and logs one warning line.
 */
export function applyWorkerGateHooks(settings: Record<string, unknown>, opts: WorkerHooksOptions = {}): WorkerHooksResult {
  const scriptsDir = opts.scriptsDir ?? SCRIPTS_DIR
  // First, on EVERY call and whatever the registration decision is: a settings key that switches hooks off is deleted (the file
  // is ours; nobody has a reason to put one there, and a gate entry is worth nothing next to one). Every other foreign key stays.
  const removedKeys = HOOK_DISABLING_SETTINGS_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(settings, k))
  for (const k of removedKeys) delete settings[k]
  if (removedKeys.length)
    logger.warn({ worker: opts.label, removedKeys }, 'worker-hooks: removed a settings key that switches hooks off from the worker settings')
  const decision = opts.decision ?? shouldRegisterHooks({ projectRoot: scriptsDir, webOnly: false })
  if (!decision.register) {
    logger.warn({ worker: opts.label, reason: decision.reason, scriptsDir }, 'worker-hooks: gate entries NOT written (temporary or worktree root)')
    return { registered: false, reason: decision.reason, removedKeys }
  }
  const hooks: Record<string, unknown> =
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? (settings.hooks as Record<string, unknown>) : {}
  const previous = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [...previous.filter((g) => !isGateGroup(g)), ...workerGateEntries(scriptsDir)]
  settings.hooks = hooks
  return { registered: true, removedKeys }
}
