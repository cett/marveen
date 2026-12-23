// Agent scaffolding: hook-injection + gates + quarantine-reader + agent-dir
// bootstrap (split out of agent-scaffold.ts for #773/#779). No module-level
// mutable state; every function is pure given its `name`/`profile` args, so
// this split is a straightforward move-and-import, unlike 776's agents.js.
//
// Owns SCRIPTS_DIR/HOOK_NODE_BIN and every hook-command-assembly /
// ensure*Hook / inject*Gate / ensure*Gate / ensureQuarantineReader /
// scaffoldAgentDir / ensureDefaultScheduledTasks function. Depends on
// resolveTemplatePlaceholders from agent-scaffold-templates.ts (one-way --
// the templates half has zero reverse dependency on this file, verified by
// grep before the split).

import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { PROJECT_ROOT, MAIN_AGENT_ID, CHANNEL_PROVIDER, STORE_DIR, SCRIPTS_DIR, BOT_NAME, WEB_PORT } from '../config.js'
import { logger } from '../logger.js'
import { channelStateDir } from '../channel-provider.js'
import { atomicWriteFileSync } from './atomic-write.js'
import { agentDir, readAgentMcpScopeRaw, readAgentToolDeny } from './agent-config.js'
import { resolveProfilePlaceholders, type ProfileTemplate } from './profiles.js'
import { MCP_TOOL_REGISTRY, parseMcpScope, buildMcpDenyList } from './mcp-tool-registry.js'
import { resolveTemplatePlaceholders } from './agent-scaffold-templates.js'
import { listEgressAllowlistValues } from '../db.js'


// SCRIPTS_DIR (config.js): when vitest runs from a git worktree under /tmp,
// PROJECT_ROOT resolves to /tmp/wt-*/ which isUnsafeHookCommand() below
// blocks. MARVEEN_SCRIPTS_DIR lets the test environment point hook-script
// lookups at the real repo root without moving PROJECT_ROOT (which is also
// the agents/ and templates/ base). Also used by resolveTemplatePlaceholders
// (agent-scaffold-templates.ts) via the same config.js export, so the
// template-sourced hook commands (settings.json.template) get the same
// worktree-safe resolution as the ones built directly in this file.

// Hook commands run under `/bin/sh -c` with a NON-interactive PATH. On nvm
// installs a bare `node` is not on that PATH, so the hook exits 127 -- which
// Claude Code treats as a NON-blocking error and lets the tool call through:
// the gate silently never enforces (atlas incident, 2026-07-30). process.execPath
// is the absolute binary of the node running this server, which by definition
// exists on the host that spawns the agents. Exported for unit tests.
export const HOOK_NODE_BIN = process.execPath

// The ONE way a gate hook command is assembled. Both halves are quoted:
// process.execPath with a space in it (native Windows `C:\Program Files`, a
// home directory with a space) would otherwise be split by `sh -c` at the
// space -- exit 127, silently non-enforcing, the exact failure this file
// exists to close. A single builder also keeps the injectors and every
// wired-already comparison byte-identical, so they cannot drift.
export function hookCommand(scriptPath: string): string {
  // The interpreter is checked before it is used, and a missing one BLOCKS.
  //
  // HOOK_NODE_BIN is process.execPath, which on a brew install is the
  // version-pinned real path (/opt/homebrew/Cellar/node@22/<version>/bin/node),
  // not the stable /opt/homebrew/bin/node symlink the launchd plist starts.
  // A `brew upgrade node@22` moves that directory, the burnt-in path goes
  // dangling, the hook exits 127 -- and 127 is exactly the non-blocking status
  // this whole file exists to stop, so the gate would go quiet again on a
  // different route (measured: the pinned path fails with 127 after a version
  // bump, the stable symlink survives).
  //
  // Burning the symlink instead is NOT the fix: nvm installs have no such
  // stable path outside the launchd PATH, which is the original defect. Making
  // the failure loud is install-manager agnostic and covers any future move.
  //
  // The message says the three things an operator needs: WHAT is missing, that
  // this is why the call is blocked (so a wall of blocked tools is not read as
  // some other breakage), and the way out -- restarting the dashboard reruns
  // the ensure* migrations, which rewrite the path. A blocking gate with no
  // stated way out is worse than a loud error.
  const miss = `governance-kapu: a hook interpretere nem talalhato (${HOOK_NODE_BIN}). A kapu ezert BLOKKOL. Javitas: inditsd ujra a dashboardot, az ujrairja a hook-utakat.`
  return `test -x "${HOOK_NODE_BIN}" || { echo "${miss}" >&2; exit 2; }; "${HOOK_NODE_BIN}" "${scriptPath}"`
}

// Wired-already predicate for the ensure* migrations: is `command` present in
// the serialized PreToolUse array? The command must be JSON-escaped before the
// includes() -- comparing the RAW string disagrees with the serialized form on
// any backslash path (Windows), where the check then never settles and every
// boot rewrites settings.json. Exported for unit tests.
export function hookCommandWired(ptuJson: string, command: string): boolean {
  return ptuJson.includes(JSON.stringify(command).slice(1, -1))
}

// Return the settings.json path for an agent.
// The main agent's path still names ~/.claude/settings.json, but since
// ISSUE1305HOOKSCOPE that file is READ-ONLY territory for this module: the
// startup self-heal (hook-registration-guard) may still prune stale entries
// out of it, while every WRITE path below refuses the main agent -- its hooks
// are repo-shipped in the tracked <PROJECT_ROOT>/.claude/settings.json
// (project scope, portable $CLAUDE_PROJECT_DIR form). Writing fleet hooks
// into the user-global file is what made them fire in the owner's own,
// unrelated Claude Code sessions (#1305: blocked WebFetch there, plus a
// prompt-injection surface and foreign content reaching fleet memory).
export function agentSettingsPath(name: string): string {
  if (name === MAIN_AGENT_ID) return join(homedir(), '.claude', 'settings.json')
  return join(agentDir(name), '.claude', 'settings.json')
}

// The single gate for the #1305 class: no scaffold write may target the
// user-global settings. Main-agent hooks ship in the repo's project settings;
// sub-agents keep their per-agent project files (agents/<n>/.claude/).
function refuseMainAgentHookWrite(name: string, fn: string): boolean {
  if (name !== MAIN_AGENT_ID) return false
  logger.debug({ fn }, 'hook write skipped for main agent: hooks are repo-shipped project settings (#1305)')
  return true
}

// Volatile tmpfs prefixes: a hook command referencing these directories is
// transient and must NOT be written into the shared ~/.claude/settings.json.
// When the /tmp directory disappears on the next reboot the referenced script
// is gone, python3/node exits non-zero, and Claude Code blocks every prompt --
// the 2026-07-14 silent fleet-freeze incident.
const _TMP_PREFIXES = ['/tmp/', '/var/tmp/', '/private/tmp/', '/dev/shm/']

// Shared hook-entry type used by ensureAgentHooks and upgradeLegacyHookCommands.
type HookEntry = { hooks?: Array<{ command?: string; timeout?: number; type?: string; prompt?: string; [k: string]: unknown }> }

// The host treats a PreToolUse hook that times out, does not start or ends with a non-zero exit other than 2
// as a NON-blocking error: the tool call runs. `onFailure: "block"` on the hook entry turns those cases into a
// deny, like exit 2. Every gate entry carries it (a gate that cannot finish must not wave the call through);
// logging / capture hooks do not (they only observe, a crash there must not stop a tool call). Accepted by
// claude 2.1.295 and later (checked against 2.1.310: the key is in the settings schema, values "continue" |
// "block"); doctor.sh requires 2.1.314 or later and fails on an older binary. A running session does not re-read settings: a respawn applies it.
export const GATE_ON_FAILURE = 'block'

// Script basenames of the PreToolUse gate hooks. A command that names one of them is a gate entry and must
// carry GATE_ON_FAILURE (tests walk the tracked settings, the template and every injector against this list;
// a new PreToolUse hook that is in neither this list nor the tests' non-gate list fails them).
export const GATE_HOOK_SCRIPTS: readonly string[] = [
  'email-send-gate.mjs',
  'self-pace-gate.mjs',
  'egress-gate.mjs',
  'bash-egress-parser.mjs',
  'destructive-gate.py',
  'auth-admin-gate.py',
  'secret-read-gate.py',
  'email-approval-gate.py',
  'outgoing-copy-gate.py',
  'tenant-skill-gate.py',
  'shell-rescan-guard.py',
]

export function isGateHookCommand(command: string): boolean {
  return GATE_HOOK_SCRIPTS.some((script) => command.includes(`/${script}`))
}

// Put onFailure:"block" on every gate entry of a parsed settings object (PreToolUse only). Idempotent, touches
// no other hook and no other field. true = something changed.
export function syncGateOnFailure(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object') return false
  const ptu = (hooks as Record<string, unknown>).PreToolUse
  if (!Array.isArray(ptu)) return false
  let changed = false
  for (const entry of ptu as HookEntry[]) {
    for (const hook of entry?.hooks ?? []) {
      if (hook && typeof hook.command === 'string' && isGateHookCommand(hook.command) && hook.onFailure !== GATE_ON_FAILURE) {
        hook.onFailure = GATE_ON_FAILURE
        changed = true
      }
    }
  }
  return changed
}

// Idempotent migration for the sub-agents already scaffolded: their gate entries were written without
// onFailure. Called at server startup next to the other ensure* steps. Skips an absent or unparseable file
// and the main agent (its entries ship in the tracked project settings, see refuseMainAgentHookWrite).
export function ensureGateOnFailure(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureGateOnFailure')) return false
  const settingsPath = agentSettingsPath(name)
  if (!existsSync(settingsPath)) return false
  let settings: Record<string, unknown>
  try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  if (!syncGateOnFailure(settings)) return false
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

/**
 * Returns true when the command is unsafe to register in shared settings:
 *   (a) it references a path under a volatile tmpfs directory, OR
 *   (b) the script path it references does not currently exist on disk.
 *
 * Exported for unit tests. Used as a registration guard in all hook-injection
 * functions so that a scratchpad / staging checkout can never pollute the
 * fleet's shared ~/.claude/settings.json with stale paths.
 */
export function isUnsafeHookCommand(command: string): boolean {
  if (_TMP_PREFIXES.some((p) => command.includes(p))) return true
  const m = command.match(/\/[^\s'"]+\.(?:py|mjs|js|sh)\b/)
  if (m && !existsSync(m[0])) return true
  return false
}

/** Extracts the script file basename from a hook command string (e.g. "staleness-guard.py"). */
function _hookScriptBasename(command: string): string | null {
  const m = command.match(/\/([^/\s'"]+\.(?:py|mjs|js|sh))\b/)
  return m ? m[1] : null
}

/**
 * In-place upgrade: for each hook command in tplHooks, if an existing hook in
 * existingHooks references the same script basename but in a different form
 * (e.g. bare `python3 /path/staleness-guard.py` vs the fail-open wrapper), the
 * existing command is replaced with the template form. No-op when the command
 * already matches exactly (idempotent).
 *
 * This runs as the first pass inside ensureAgentHooks so that legacy bare
 * commands are upgraded automatically on every startup without any manual steps
 * -- satisfying the zero-touch migration requirement for upstream distribution.
 *
 * Exported for unit testing.
 */
export function upgradeLegacyHookCommands(
  existingHooks: Record<string, unknown>,
  tplHooks: Record<string, unknown>,
): boolean {
  let changed = false
  for (const [event, tplEntries] of Object.entries(tplHooks)) {
    const existEntries = existingHooks[event]
    if (!Array.isArray(existEntries)) continue
    for (const tplEntry of tplEntries as HookEntry[]) {
      for (const tplHook of tplEntry.hooks ?? []) {
        if (!tplHook.command || isUnsafeHookCommand(tplHook.command)) continue
        const tplBn = _hookScriptBasename(tplHook.command)
        if (!tplBn) continue
        for (const existEntry of existEntries as HookEntry[]) {
          for (const existHook of existEntry.hooks ?? []) {
            if (!existHook.command) continue
            const existBn = _hookScriptBasename(existHook.command)
            if (existBn === tplBn && existHook.command !== tplHook.command) {
              existHook.command = tplHook.command
              if (tplHook.timeout != null) existHook.timeout = tplHook.timeout
              changed = true
            }
          }
        }
      }
    }
  }
  return changed
}

// An agent-type hook (the PreCompact memory-save prompt) whose text still tells the agent to read the
// shared dashboard token file with cat and curl with it. The template moved to the scripts/agent-api.sh
// wrapper (the agent's own token), but ensureAgentHooks only ever added missing command hooks, so an
// agent scaffolded before that kept the old recipe: every compaction made a shared-token call, and the
// path in it (a /Documents/marveen checkout) does not exist on this install, so it also 401'd.
// Exported so a test pins the list: it is NOT extended for later template versions (those go into
// PREVIOUS_TEMPLATE_PROMPT_HASHES below, an exact match, not a substring that an operator's edit could also contain).
export const LEGACY_PROMPT_MARKERS = ['/store/.dashboard-token', '/Documents/marveen']

// The identity values a template prompt is resolved with (resolveTemplatePlaceholders): the install's checkout path,
// the bot name and the dashboard port. Passed in so the comparison below is testable under any identity.
export interface PromptIdentity {
  projectRoot: string
  botName: string
  webPort: number | string
}

/**
 * An existing (resolved) prompt written back to the PLACEHOLDER form the template carries: the install's own values
 * become {{PROJECT_ROOT}}, `localhost:<port>` becomes `localhost:{{WEB_PORT}}` and the bot name becomes {{BOT_NAME}},
 * the longest value first (so a bot name that is part of the checkout path cannot split it). The placeholder form is
 * the same on every install, which is what makes a hash of it install-independent.
 *
 * It is a heuristic and errs on the safe side: when a value also occurs in the text for another reason (a bot name
 * that is an ordinary word of the prompt) the result is simply not the template text, its hash is not in the Set and
 * the prompt is left alone. An empty value is skipped (replacing '' would rewrite the whole text).
 *
 * Exported for unit testing.
 */
export function normalizePromptPlaceholders(prompt: string, id: PromptIdentity): string {
  const pairs: Array<[string, string]> = [
    [id.botName, '{{BOT_NAME}}'],
    [`localhost:${String(id.webPort)}`, 'localhost:{{WEB_PORT}}'],
    [id.projectRoot, '{{PROJECT_ROOT}}'],
  ]
  pairs.sort((a, b) => b[0].length - a[0].length)
  let text = prompt
  for (const [value, placeholder] of pairs) {
    if (value === '' || value === 'localhost:') continue
    text = text.replaceAll(value, placeholder)
  }
  return text
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

// SHA-256 of every EARLIER template version of the PreCompact memory-save prompt that carries no
// LEGACY_PROMPT_MARKERS entry (the marker versions are covered by the marker branch), hashed in the PLACEHOLDER form
// the template file holds ({{BOT_NAME}}, {{PROJECT_ROOT}}, {{WEB_PORT}} unresolved). An existing agent prompt whose
// normalised text hashes into this Set is an unedited copy of an old template and is replaced by the current one; an
// operator's edit (any one-character difference, a CRLF, a removed line) hashes elsewhere and stays.
//
// The CURRENT template prompt is NOT in the Set (it is the target). WHEN A COMMIT CHANGES THE PreCompact PROMPT TEXT
// OF templates/settings.json.template, ADD THE SHA-256 OF THE PROMPT IT REPLACES here (the placeholder form: parse
// the template at the parent commit and hash hooks.PreCompact[].hooks[type=agent].prompt), or the agents that carry
// that version keep it for good. Regenerate by reading the history, not by hashing a resolved prompt:
//   git log --reverse --format=%h -- templates/settings.json.template, then for each commit
//   git show <hash>:templates/settings.json.template, take the PreCompact agent prompt, sha256 of the raw text.
// Version (first template commit) -> hash:
//   e4dbcba2  the first memory-save prompt (curl to localhost:3420, no placeholders)
//   a10505fe  agent_id from CLAUDE.md, localhost:3420 written out
//   372efbf3  skill generation steps added
//   890fa36c  the scripts/agent-api.sh wrapper, {{PROJECT_ROOT}} and {{BOT_NAME}}
//   3fb54a54  the port named outright ({{WEB_PORT}}); also the text of ee9f0566
const PREVIOUS_TEMPLATE_PROMPT_HASHES: ReadonlySet<string> = new Set([
  '6365d9286ae5da25feff4947e2c3d7ad5501bced9a3c010fa63cebf28c4e23a2',
  '636a0357be1d1ab08a3d1c19d2638e6625ebbf82ae24f3619cbe339129581652',
  '8222f43aa749d8cf3086ea425ebf42762c18aa5a1018381a316c7f3622a2647f',
  '5e8637c2af232c883c2ae49f14f10fa6b713bdd57cd6eeb9957daa04ed3ccd71',
  '40586a959ee5f4517a4410454d58ad98c39e6e7dffe95102d966c47b1b95fad7',
])

/**
 * True when `prompt` is, byte for byte, an earlier template version of the PreCompact prompt as this install resolved
 * it. Two reads, either is enough: the raw text (the oldest versions carry no placeholder, so their hash is the same
 * on every install) and the text normalised back to its placeholders (the versions that name the checkout, the bot
 * and the port). Exported for unit testing.
 */
export function isPreviousTemplatePrompt(prompt: string, id: PromptIdentity): boolean {
  return PREVIOUS_TEMPLATE_PROMPT_HASHES.has(sha256Hex(prompt))
    || PREVIOUS_TEMPLATE_PROMPT_HASHES.has(sha256Hex(normalizePromptPlaceholders(prompt, id)))
}

// The identity this process resolves the template with (the same values resolveTemplatePlaceholders injects).
const installPromptIdentity = (): PromptIdentity => ({ projectRoot: PROJECT_ROOT, botName: BOT_NAME, webPort: WEB_PORT })

/**
 * In-place upgrade of agent-type hook prompts: an existing prompt that carries a legacy marker, or is an unedited copy
 * of an earlier template version (PREVIOUS_TEMPLATE_PROMPT_HASHES), is replaced with the template's prompt for the
 * same event. Any other prompt is left alone (an operator's own edit), and an identical one is a no-op, so this is
 * idempotent: after the replacement the prompt IS the template's and the second pass changes nothing.
 *
 * Exported for unit testing.
 */
export function upgradeLegacyAgentPrompts(
  existingHooks: Record<string, unknown>,
  tplHooks: Record<string, unknown>,
  identity: PromptIdentity = installPromptIdentity(),
): boolean {
  let changed = false
  for (const [event, tplEntries] of Object.entries(tplHooks)) {
    const existEntries = existingHooks[event]
    if (!Array.isArray(existEntries)) continue
    for (const tplEntry of tplEntries as HookEntry[]) {
      for (const tplHook of tplEntry.hooks ?? []) {
        if (tplHook.type !== 'agent' || typeof tplHook.prompt !== 'string') continue
        if (LEGACY_PROMPT_MARKERS.some((m) => (tplHook.prompt as string).includes(m))) continue
        for (const existEntry of existEntries as HookEntry[]) {
          for (const existHook of existEntry.hooks ?? []) {
            if (existHook.type !== 'agent' || typeof existHook.prompt !== 'string') continue
            if (existHook.prompt === tplHook.prompt) continue
            const existPrompt = existHook.prompt
            if (!LEGACY_PROMPT_MARKERS.some((m) => existPrompt.includes(m)) && !isPreviousTemplatePrompt(existPrompt, identity)) continue
            existHook.prompt = tplHook.prompt
            if (tplHook.timeout != null) existHook.timeout = tplHook.timeout
            changed = true
          }
        }
      }
    }
  }
  return changed
}

// Idempotent migration: every agent's settings.json should carry the
// PreCompact hook (memory save + skill reflection). Pre-refactor agents
// were scaffolded before scaffoldAgentDir seeded the template, so their
// file is permissions-only. Merge the template's hooks block in place.
// Also handles the main agent (MAIN_AGENT_ID) whose settings.json is at
// ~/.claude/settings.json -- voice hook is added alongside existing hooks.
export function ensureAgentHooks(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureAgentHooks')) return false
  const settingsPath = agentSettingsPath(name)
  const tplPath = join(PROJECT_ROOT, 'templates', 'settings.json.template')
  if (!existsSync(tplPath)) return false
  let tpl: Record<string, unknown>
  try {
    const raw = resolveTemplatePlaceholders(readFileSync(tplPath, 'utf-8'))
    tpl = JSON.parse(raw)
  } catch {
    return false
  }
  if (!tpl.hooks) return false
  let existing: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { /* overwrite */ }
  }
  const tplHooks = tpl.hooks as Record<string, unknown>
  if (existing.hooks) {
    // Merge strategy:
    //   0. Upgrade pass: in-place replace any legacy bare hook commands with the
    //      fail-open wrapper form (basename-matched). This runs before the add pass
    //      so the exact-match dedup in step 2 sees the upgraded commands and skips
    //      them -- avoiding the double-entry bug where the wrapper is added alongside
    //      the old bare command.
    //   1. If a hook event is entirely missing: add it wholesale.
    //   2. If the event exists: add any template hook commands not yet present
    //      as a new hook group entry (preserves existing hooks like telegram_progress.py).
    //   3. Sync the timeout of any command hook whose command matches but timeout differs.
    const existingHooks = existing.hooks as Record<string, unknown>
    let changed = upgradeLegacyHookCommands(existingHooks, tplHooks)
    if (upgradeLegacyAgentPrompts(existingHooks, tplHooks)) changed = true
    for (const [event, handlers] of Object.entries(tplHooks)) {
      if (!existingHooks[event]) {
        existingHooks[event] = handlers
        changed = true
      } else {
        const tplEntries = handlers as HookEntry[]
        const existEntries = existingHooks[event] as HookEntry[]
        // Collect all command strings already present in this event's hook groups.
        const existingCommands = new Set(
          existEntries.flatMap((e) => (e.hooks ?? []).map((h) => h.command).filter(Boolean)),
        )
        for (const tplEntry of tplEntries) {
          // Add hooks that are missing AND safe to register (registration guard).
          const newHooks = (tplEntry.hooks ?? []).filter(
            (h) => h.command && !existingCommands.has(h.command) && !isUnsafeHookCommand(h.command),
          )
          if (newHooks.length > 0) {
            existEntries.push({ ...tplEntry, hooks: newHooks })
            changed = true
          }
          // Sync timeouts for hooks that already exist with a stale timeout.
          for (const tplHook of tplEntry.hooks ?? []) {
            if (!tplHook.command || tplHook.timeout == null) continue
            for (const existEntry of existEntries) {
              for (const existHook of existEntry.hooks ?? []) {
                if (existHook.command === tplHook.command && existHook.timeout !== tplHook.timeout) {
                  existHook.timeout = tplHook.timeout
                  changed = true
                }
              }
            }
          }
        }
      }
    }
    if (!changed) return false
  } else {
    // No hooks yet: seed from template, filtering unsafe commands before writing.
    const safeHooks: Record<string, unknown> = {}
    for (const [event, entries] of Object.entries(tplHooks)) {
      const safeEntries = (entries as HookEntry[]).map((entry) => ({
        ...entry,
        hooks: (entry.hooks ?? []).filter((h) => !h.command || !isUnsafeHookCommand(h.command)),
      })).filter((entry) => (entry.hooks?.length ?? 0) > 0)
      if (safeEntries.length > 0) safeHooks[event] = safeEntries
    }
    existing.hooks = safeHooks
  }
  // For the main agent, ~/.claude already exists; sub-agents need the dir created.
  if (name !== MAIN_AGENT_ID) mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
  return true
}

// Idempotent migration: ensure the staleness-guard UserPromptSubmit hook is
// present. Unlike ensureAgentHooks (which seeds the WHOLE hooks block only for
// hook-less agents), this MERGES a single UserPromptSubmit entry into an agent
// that already has other hooks -- so the guard reaches the existing fleet, not
// just freshly-scaffolded agents. The guard warns the agent when an inbound
// <channel ts="..."> message was delivered long after it was sent (a lagged /
// re-delivered message that may be stale), so it re-confirms before irreversible
// actions. Re-running is a no-op once the entry exists (matched by command path).
// Fail-open wrapper: if the script file is missing (e.g. after a /tmp checkout is
// cleaned up), the bash test exits 0 instead of letting python3 exit non-zero and
// blocking the prompt. Intentional policy blocks (the script exists and returns
// non-zero) are still propagated via exec. The script path appears twice so the
// guard regex below can still match it.
const _stalenessScript = join(SCRIPTS_DIR, 'scripts', 'hooks', 'staleness-guard.py')
const STALENESS_HOOK_CMD = `bash -c '[ -f ${_stalenessScript} ] && exec python3 ${_stalenessScript}; exit 0'`

export function ensureAgentStalenessHook(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureAgentStalenessHook')) return false
  // agentSettingsPath() maps MAIN_AGENT_ID to ~/.claude/settings.json; using
  // agentDir() directly here would create a spurious agents/<main> dir and make
  // the main agent show up as a phantom "down" agent on the dashboard.
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ups = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit as unknown[] : []
  // Idempotency: already wired if any command entry references the guard script.
  const already = JSON.stringify(ups).includes('staleness-guard.py')
  if (already) return false
  // Registration guard: don't write a /tmp or non-existent path into shared settings.
  if (isUnsafeHookCommand(STALENESS_HOOK_CMD)) return false
  ups.push({ hooks: [{ type: 'command', command: STALENESS_HOOK_CMD, timeout: 10 }] })
  hooks.UserPromptSubmit = ups
  settings.hooks = hooks
  // Main agent's ~/.claude already exists; only sub-agent dirs need creating.
  if (name !== MAIN_AGENT_ID) mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Phase-4 sub-agent extension: wire the context-watchdog PostToolUse
// hook (scripts/hooks/context-watchdog.py) into every PERSISTENT NAMED
// FLEET SUB-AGENT's own settings.json -- proactive-compaction HANDOFF
// coverage, previously main-channels-agent-only (see the hook's own module
// docstring for the phase-1..3 history and the design discussion on why the
// ephemeral agent-worker.ts pool is intentionally excluded).
//
// Deliberately SKIPS MAIN_AGENT_ID: the main agent's copy of this hook is
// registered by hand in the project-tracked .claude/settings.json (not
// agentSettingsPath(), which for MAIN_AGENT_ID resolves to the separate
// ~/.claude/settings.json global file -- see agentSettingsPath()'s own
// comment). Wiring it there too would fire the hook twice per main-agent
// tool call (both registrations execute), double-writing token rows and
// potentially double-emitting a HANDOFF for the same context spike.
//
// Same fail-open bash-wrapper convention as STALENESS_HOOK_CMD (a scaffold-
// managed hook must tolerate a stale/removed script path without blocking
// the tool call it's attached to).
const _contextWatchdogScript = join(SCRIPTS_DIR, 'scripts', 'hooks', 'context-watchdog.py')
const CONTEXT_WATCHDOG_HOOK_CMD = `bash -c '[ -f ${_contextWatchdogScript} ] && exec python3 ${_contextWatchdogScript}; exit 0'`

export function ensureContextWatchdogHook(name: string): boolean {
  if (name === MAIN_AGENT_ID) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptu = Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse as unknown[] : []
  // Idempotency: already wired if any command entry references the script.
  const already = JSON.stringify(ptu).includes('context-watchdog.py')
  if (already) return false
  // Registration guard: don't write a /tmp or non-existent path into settings.
  if (isUnsafeHookCommand(CONTEXT_WATCHDOG_HOOK_CMD)) return false
  ptu.push({ hooks: [{ type: 'command', command: CONTEXT_WATCHDOG_HOOK_CMD, timeout: 10 }] })
  hooks.PostToolUse = ptu
  settings.hooks = hooks
  mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// tool-log-capture.py on the three events of a tool call, for the sub-agents already scaffolded: PreToolUse announces
// the running tool (fleet live view), PostToolUse and PostToolUseFailure log the call and end it. A failed call raises
// only the failure event, so an agent with the start entry but not both end entries would show calls as still running.
// Each event is checked on its own: an event that already names the script is left as it is (a hand-made entry too), and
// so is an event whose value is not a list. A logging hook: no onFailure, silent when the script is missing. The main
// agent's entries are in the tracked .claude/settings.json. A running session does not re-read settings: it applies from
// the next start.
const _toolLogScript = join(SCRIPTS_DIR, 'scripts', 'hooks', 'tool-log-capture.py')
const TOOL_LOG_HOOK_CMD = `bash -c '[ -f ${_toolLogScript} ] && exec python3 ${_toolLogScript}; exit 0'`
const TOOL_LOG_EVENTS = [
  // async: the call does not wait for the announcement
  { event: 'PreToolUse', extra: { async: true } },
  { event: 'PostToolUse', extra: {} },
  { event: 'PostToolUseFailure', extra: {} },
]

export function ensureToolLogHooks(name: string): boolean {
  if (name === MAIN_AGENT_ID) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const hooks = (settings.hooks ?? {}) as Record<string, unknown>
  if (typeof hooks !== 'object' || Array.isArray(hooks)) return false
  if (isUnsafeHookCommand(TOOL_LOG_HOOK_CMD)) return false
  let changed = false
  for (const { event, extra } of TOOL_LOG_EVENTS) {
    const entries = hooks[event] ?? []
    if (!Array.isArray(entries) || JSON.stringify(entries).includes('tool-log-capture.py')) continue
    hooks[event] = [...entries, { matcher: '*', hooks: [{ type: 'command', command: TOOL_LOG_HOOK_CMD, ...extra, timeout: 10 }] }]
    changed = true
  }
  if (!changed) return false
  settings.hooks = hooks
  mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

export function writeAgentSettingsFromProfile(name: string, profile: ProfileTemplate): void {
  const agentRoot = agentDir(name)
  const settingsDir = join(agentRoot, '.claude')
  const settingsPath = join(settingsDir, 'settings.json')
  mkdirSync(settingsDir, { recursive: true })
  let existing: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { existing = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { /* overwrite */ }
  }
  const ctx = { HOME: homedir(), AGENT_DIR: agentRoot }
  const denyList = profile.filesystem.deny.map(p => resolveProfilePlaceholders(p, ctx))
  // Self-pace tool-name deny: every sub-agent (NOT the main agent) is denied the
  // Claude Code runtime self-scheduling tools. A whole-tool-name deny IS enforced
  // even under --dangerously-skip-permissions (deny is checked BEFORE the bypass
  // allow), so this is a fail-closed layer; the self-pace-gate hook below covers
  // the Bash escape routes a name-deny cannot reach. (2026-06-26 autonom-kor fix.)
  if (agentGetsGovernanceGates(name)) denyList.push(...SELF_PACE_TOOL_DENY)
  // Per-agent MCP capability scope: when mcpScope is defined in agent-config.json,
  // deny every MCP tool in the registry that is NOT in the scope. When mcpScope is
  // absent, no MCP denies are added (unmanaged = backward-compat). Deny is enforced
  // even under --dangerously-skip-permissions (same guarantee as SELF_PACE_TOOL_DENY).
  const mcpScope = parseMcpScope(readAgentMcpScopeRaw(name))
  denyList.push(...buildMcpDenyList(mcpScope, MCP_TOOL_REGISTRY))
  // Fleet baseline: the deny FLOOR every agent gets regardless of profile. Pushed here rather than
  // copied into each templates/profiles/*.json so a profile added tomorrow cannot silently ship
  // without it. Deduped against what the profile already declared (several profiles carry some of
  // these), so the written file stays readable.
  for (const rule of FLEET_BASELINE_DENY.map(r => resolveProfilePlaceholders(r, ctx))) {
    if (!denyList.includes(rule)) denyList.push(rule)
  }
  // Per-agent tool-name deny (agent-config.json "toolDeny"): merged LAST and on EVERY spawn, because
  // this function replaces the deny list wholesale -- a name written straight into settings.json
  // disappears at the next respawn. A whole-tool-name deny also drops the tool's schema from the
  // prompt, which is the point: it is the context handle for a sub-agent that never needs
  // Artifact/Workflow/etc. Bare names only (sanitizeToolDenyList), so it can only widen the deny list.
  for (const tool of readAgentToolDeny(name)) {
    if (!denyList.includes(tool)) denyList.push(tool)
  }
  existing.permissions = {
    allow: profile.filesystem.allow.map(p => resolveProfilePlaceholders(p, ctx)),
    deny: denyList,
  }
  // Governance hard-gates: every sub-agent (NOT the main agent) gets PreToolUse
  // hooks. Re-applied on every spawn (this function regenerates settings.json),
  // so they survive respawns. (a) email-send block -- outbound email routes
  // through the main agent. (b) self-pace block -- no ScheduleWakeup/Cron*/Bash
  // self-injection. (c) egress gate -- WebFetch calls that are not on the known
  // API allowlist are hard-blocked and logged; arbitrary web content must go
  // through the quarantine-reader sub-agent. (d) destructive-command gate --
  // genuinely irreversible Bash commands (rm/mv/shred/sudo/mkfs/dd) and
  // credential-path access are hard-blocked regardless of permission mode.
  // (e) auth-admin gate -- no dashboard-user/security-reset CLI (except `list`),
  // no --password-stdin, no write to the live store's auth tables.
  // (f) shell-rescan guard -- a backtick in a double-quoted string or an unquoted
  // heredoc body, and ${v@P}, are refused (accidental re-evaluation of pasted prose).
  // The MAIN_AGENT_ID is exempt from (a) and (b) but NOT from (c), (d), (e) or (f) --
  // every agent can be hijacked via an injected WebFetch call or a destructive
  // command, including the main one. Merge/deploy is NOT gated: the operator
  // authorizes those autonomously (so test/deploy runs are never blocked); the
  // actual incident vector -- an agent answering its OWN posed question -- is
  // covered by the self-pace block + the #0 CLAUDE.md doctrine.
  if (agentGetsEmailGate(name)) injectEmailSendGate(existing)
  if (agentGetsGovernanceGates(name)) injectSelfPaceGate(existing)
  injectEgressGate(existing)
  if (agentGetsBashEgressParser(name)) injectBashEgressParser(existing)
  injectDestructiveGate(existing)
  injectAuthAdminGate(existing)
  injectShellRescanGuard(existing)
  if (name !== MAIN_AGENT_ID) injectTenantHooks(existing)
  atomicWriteFileSync(settingsPath, JSON.stringify(existing, null, 2))
}

// Which agents are subject to the email-send hard-gate: every agent EXCEPT the
// main agent (MAIN_AGENT_ID, e.g. Marveen). Name-agnostic -- keyed on the
// configured main-agent id, not a hardcoded 'marveen', so a customer install
// gates its own sub-agents and exempts its own owner (distribution-hardcode
// rule). Pure + exported so the main-exempt guarantee is unit-testable.
export function agentGetsEmailGate(name: string): boolean {
  return name !== MAIN_AGENT_ID
}

// Idempotently wire the email-send-gate PreToolUse hook into a settings.json
// object. A deny-list rule alone would NOT enforce this: permissive profiles
// launch with --dangerously-skip-permissions, which bypasses allow/deny --
// hooks run regardless of permission mode. Name-agnostic so a customer install
// gates its own sub-agents (the caller's MAIN_AGENT_ID guard exempts the owner).
export function injectEmailSendGate(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = hookCommand(join(SCRIPTS_DIR, 'scripts', 'email-send-gate.mjs'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    matcher: 'Bash|send_email',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  // Drop any prior email-gate entry (respawn re-runs this) before re-adding, so
  // the hook never accumulates duplicates; other PreToolUse entries are kept.
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('email-send-gate.mjs')),
    entry,
  ]
}

// Claude Code runtime self-scheduling tool names denied for sub-agents (fail-
// closed, enforced even under --dangerously-skip-permissions). The Bash escape
// routes are covered by the self-pace-gate hook, which a name-deny cannot reach.
const SELF_PACE_TOOL_DENY = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger']

// The fleet-wide deny FLOOR (ported from upstream #1679, DENYARGS925). permissions.deny is rebuilt
// WHOLESALE from the security profile on every spawn, so a rule that lives only in one profile, or is
// hand-written into a settings.json, is not a floor: it is whatever the agent's profile happens to
// carry, and it disappears at the next respawn. One list, applied to all profiles.
//
// A sub-agent gets it from writeAgentSettingsFromProfile (so it takes effect at the next SPAWN, there
// is no startup migration); the main agent gets the same rules from the repo's tracked
// .claude/settings.json, which the scaffold never writes (`~` in place of ${HOME}); a test keeps the
// two in step.
//
// Bash(curl -X POST:*) is deliberately NOT in the floor (owner decision): an argument-bearing rule matches
// the command's leading words exactly, so `curl -s -X POST` walks past it, which makes it a weak guard, and
// it would deny the fleet's own `curl -X POST http://localhost:...` dashboard recipes. A profile may still
// carry it itself (marketer and researcher do).
//
// Two rules are deliberately weaker than they look, kept for the owner's posture and not as protection:
//   Bash(git push --force:*) and Bash(git push -f:*) are FRICTION against a slip, not a guard:
//     `git push --quiet --force <remote>` and `/usr/bin/git push --force <remote>` both run on a list
//     carrying them (an inserted flag, `git -C <path>` or an absolute path moves the words out from
//     under the rule). A force-push guard has to PARSE the command, which is a hook's job.
//   Bash(sudo:*) holds against an inserted prefix word but NOT against an absolute path
//     (`/usr/bin/sudo -n true`), which is why it has the `*/sudo *` partner. The partner matches the
//     whole command text, so a command that merely NAMES a path ending in `/sudo` is denied too: the
//     safe direction, but an over-match.
//
// The narrow rm rules (`rm -rf ${HOME}`, `rm -rf /`) have NO `*/` partner: the absolute-path form
// (`/usr/bin/rm -rf /`) is NOT covered by the deny list. The HOME form differs by channel: a sub-agent
// gets the RESOLVED absolute home, the main agent the tracked file with `~`; that a Bash rule matches the
// typed `~` text, and not the shell's expansion of it, has not been measured.
//
// NOT in the floor, on purpose: the broad Bash(rm:*) and its `*/rm *` partner (a fleet-wide rm ban
// refuses real daily work, and a compound command containing one is refused AS A WHOLE; a profile may
// still carry it, marketer does), Bash(*/git *) (it also blocks read-only calls), and a Read() rule for
// the token files under store/ (every agent reads those with `cat` every round; whether a Read() rule
// reaches a Bash read is unmeasured).
//
// The ${HOME} placeholder is resolved through resolveProfilePlaceholders like any profile rule.
export const FLEET_BASELINE_DENY = [
  'Read(${HOME}/.ssh/**)',
  'Read(${HOME}/.aws/**)',
  'Read(${HOME}/.gnupg/**)',
  'Read(${HOME}/.env)',
  'Read(**/.env)',
  'Bash(sudo:*)',
  'Bash(*/sudo *)',
  'Bash(rm -rf ${HOME}:*)',
  'Bash(rm -rf /:*)',
  'Bash(git push --force:*)',
  'Bash(git push -f:*)',
  'mcp__playwright__browser_run_code_unsafe',
]

// Which agents are subject to the self-pace gate: every agent EXCEPT the main
// agent (same name-agnostic main-exempt rule as the email gate). Pure + exported
// so the main-exempt guarantee is unit-testable.
export function agentGetsGovernanceGates(name: string): boolean {
  return name !== MAIN_AGENT_ID
}

// Idempotently wire the self-pace-gate PreToolUse hook (blocks ScheduleWakeup /
// Cron* / RemoteTrigger + the Bash self-injection routes). Same shape + dedupe
// discipline as injectEmailSendGate.
export function injectSelfPaceGate(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = hookCommand(join(SCRIPTS_DIR, 'scripts', 'self-pace-gate.mjs'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    // Write|Edit|NotebookEdit are included so the gate actually fires on the
    // native-file route to the self-schedule store (gateDecision blocks a Write
    // to scheduled_tasks.json); a Bash-only matcher would leave that route open.
    matcher: 'ScheduleWakeup|CronCreate|CronDelete|CronList|RemoteTrigger|Bash|Write|Edit|MultiEdit|NotebookEdit',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('self-pace-gate.mjs')),
    entry,
  ]
}

// Idempotently wire the egress-gate PreToolUse hook (hard-blocks WebFetch to
// any URL not on the known API allowlist, logs blocked calls). Applied to ALL
// agents including MAIN_AGENT_ID -- the hook defends against prompt-injection
// that exfiltrates data via an outbound WebFetch, and the main agent faces the
// same risk as sub-agents. Same dedupe shape as the other gate injectors.
export function injectEgressGate(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = hookCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'egress-gate.mjs'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    matcher: 'WebFetch',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('egress-gate.mjs')),
    entry,
  ]
}

// Which agents get the Bash egress parser (EGRESSPARSER923): every sub-agent,
// NOT the main agent. The main agent's hooks are repo-shipped in the tracked
// project settings (ISSUE1305HOOKSCOPE) and the shared user config root is also
// the owner's interactive shell, so a Bash hook written there would bind the
// owner's own sessions. Widening it to the main agent is a separate owner
// decision, not a side effect of this gate.
export function agentGetsBashEgressParser(name: string): boolean {
  return name !== MAIN_AGENT_ID
}

// Idempotently wire the bash-egress-parser PreToolUse hook. It denies Bash
// calls that reach an EXTERNAL host (curl, an interpreter one-liner with a
// network primitive, a URL held in a variable) by PARSING the command, with
// localhost always allowed. See the script header for what stays open. The
// dedupe key is the script basename, which deliberately does NOT contain
// 'egress-gate.mjs' -- injectEgressGate's filter would drop it.
export function injectBashEgressParser(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = hookCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'bash-egress-parser.mjs'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    matcher: 'Bash',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('bash-egress-parser.mjs')),
    entry,
  ]
}

// Fail-closed python3 preamble for the destructive-command gate. Mirrors
// hookCommand()'s node preamble, but destructive-gate.py runs under python3,
// looked up on PATH rather than pinned to HOOK_NODE_BIN -- python3 is not a
// bundled Node binary tied to this server's own process.execPath, so a
// `command -v` PATH lookup (same form as the tracked project settings'
// WebFetch/node preamble) is the portable equivalent. No interpreter -> BLOCK
// (exit 2), never fail-open silence. Exported for unit tests.
export function destructiveGateCommand(scriptPath: string): string {
  const miss = 'destructive-gate: python3 not found -- DENY'
  return `command -v python3 >/dev/null 2>&1 || { echo '${miss}' >&2; exit 2; }; python3 "${scriptPath}"`
}

// Idempotently wire the destructive-gate PreToolUse hook (hard-blocks
// genuinely destructive Bash commands -- rm/mv/shred/sudo/mkfs/dd -- and
// credential-path reads/writes). Applied to ALL agents including
// MAIN_AGENT_ID -- same rationale as the egress gate: prompt injection or a
// plain mistake can steer any agent into a destructive command, not only a
// sub-agent's. Same dedupe shape as the other gate injectors.
export function injectDestructiveGate(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = destructiveGateCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'destructive-gate.py'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    matcher: 'Bash',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  // Drop any prior destructive-gate entry (respawn re-runs this) before
  // re-adding, so the hook never accumulates duplicates; other PreToolUse
  // entries are kept.
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('destructive-gate.py')),
    entry,
  ]
}

// Idempotent migration: ensure every agent's settings.json carries the
// destructive-gate hook. Called at server startup (alongside
// ensureAgentStalenessHook/ensureEgressGate) so the hook is applied to both
// existing and newly-created agents without a full respawn. Returns true if
// the file was updated, false if already wired. Same main-agent-exempt
// rationale as ensureEgressGate: the main agent's copy is repo-shipped in
// the tracked project .claude/settings.json (portable, fail-CLOSED
// `command -v python3` form), not written here.
export function ensureDestructiveGate(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureDestructiveGate')) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const command = destructiveGateCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'destructive-gate.py'))
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptu = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as unknown[] : []
  // Idempotency: already wired only if an entry references the
  // destructive-gate script AND already matches the current command form.
  const ptuJson = JSON.stringify(ptu)
  if (ptuJson.includes('destructive-gate.py') && hookCommandWired(ptuJson, command)) return false
  if (isUnsafeHookCommand(command)) return false
  injectDestructiveGate(settings)
  if (name !== MAIN_AGENT_ID) mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Fail-closed python3 preamble for the auth-admin gate. Same form and the
// same PATH-lookup rationale as destructiveGateCommand(); only the DENY label
// differs, so a missing interpreter names the gate that blocked. Exported for
// unit tests.
export function authAdminGateCommand(scriptPath: string): string {
  const miss = 'auth-admin-gate: python3 not found -- DENY'
  return `command -v python3 >/dev/null 2>&1 || { echo '${miss}' >&2; exit 2; }; python3 "${scriptPath}"`
}

// Idempotently wire the auth-admin-gate PreToolUse hook (an agent's Bash may
// not run the dashboard-user / security-reset CLI except the read-only
// `list`, may not pass --password-stdin, and may not write the auth tables of
// the live store). Applied to ALL agents including MAIN_AGENT_ID, same
// rationale as the destructive gate: any agent can be steered into minting
// itself a login or approving its own request. Same dedupe shape as the
// other gate injectors.
export function injectAuthAdminGate(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = authAdminGateCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'auth-admin-gate.py'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    matcher: 'Bash',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('auth-admin-gate.py')),
    entry,
  ]
}

// Idempotent migration: ensure every sub-agent's settings.json carries the
// auth-admin-gate hook. Called at server startup next to
// ensureDestructiveGate, so existing agents get it without a respawn. Returns
// true if the file was updated. The main agent is exempt here for the same
// reason as ensureDestructiveGate: its copy ships in the tracked project
// .claude/settings.json.
export function ensureAuthAdminGate(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureAuthAdminGate')) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const command = authAdminGateCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'auth-admin-gate.py'))
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptu = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as unknown[] : []
  const ptuJson = JSON.stringify(ptu)
  if (ptuJson.includes('auth-admin-gate.py') && hookCommandWired(ptuJson, command)) return false
  if (isUnsafeHookCommand(command)) return false
  injectAuthAdminGate(settings)
  if (name !== MAIN_AGENT_ID) mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Fail-closed python3 preamble for the shell-rescan guard. Same form as destructiveGateCommand(); only the DENY
// label differs. Exported for unit tests.
export function shellRescanGuardCommand(scriptPath: string): string {
  const miss = 'shell-rescan-guard: python3 not found -- DENY'
  return `command -v python3 >/dev/null 2>&1 || { echo '${miss}' >&2; exit 2; }; python3 "${scriptPath}"`
}

// Idempotently wire the shell-rescan-guard PreToolUse hook: a Bash command whose own text the shell would
// re-scan (a backtick inside a double-quoted string, a backtick in an unquoted heredoc body, ${v@P}) is
// refused. It stops the ACCIDENTAL re-evaluation of data that drifted into a command; it does not stop a
// deliberate one (eval, bash -c "$x") and says so in its refusal. Applied to ALL agents including
// MAIN_AGENT_ID, like the destructive gate: any agent can paste prose into a command. Fail-closed with
// onFailure:"block" (GATE_ON_FAILURE); no backstop, no comment escape.
export function injectShellRescanGuard(existing: Record<string, unknown>): void {
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const command = shellRescanGuardCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'shell-rescan-guard.py'))
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(command)) return
  const entry = {
    matcher: 'Bash',
    hooks: [{ type: 'command', command, timeout: 10, onFailure: GATE_ON_FAILURE }],
  }
  const prev = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    ...prev.filter((e) => !JSON.stringify(e).includes('shell-rescan-guard.py')),
    entry,
  ]
}

// Idempotent migration: ensure every sub-agent's settings.json carries the shell-rescan-guard hook. Called at
// server startup next to ensureAuthAdminGate, so existing agents get it without a respawn. Returns true if the
// file was updated. The main agent is exempt here for the same reason as ensureDestructiveGate: its copy ships
// in the tracked project .claude/settings.json.
export function ensureShellRescanGuard(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureShellRescanGuard')) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const command = shellRescanGuardCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'shell-rescan-guard.py'))
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptu = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as unknown[] : []
  const ptuJson = JSON.stringify(ptu)
  if (ptuJson.includes('shell-rescan-guard.py') && hookCommandWired(ptuJson, command)) return false
  if (isUnsafeHookCommand(command)) return false
  injectShellRescanGuard(settings)
  if (name !== MAIN_AGENT_ID) mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Tenant use-time isolation hooks (agent_tenant_context + tenant-skill gate):
//   - scripts/hooks/tenant-context.py, UserPromptSubmit: records which tenant the request the agent is
//     about to serve belongs to (exit 2 refuses the prompt when the previous context cannot be invalidated);
//   - scripts/hooks/tenant-skill-gate.py, PreToolUse: keeps a tenant's skills inside that tenant's requests
//     (Skill tool, and file/shell tools that point into a tenant skill directory).
// Both are fail-CLOSED python3 commands like the destructive gate: no interpreter -> BLOCK. They are wired
// into every sub-agent (a single-tenant or tenant-less agent passes through cheaply: the gate only reads the
// DB when a call can involve a tenant skill). The main agent is exempt here: its hooks are repo-shipped
// project settings (see refuseMainAgentHookWrite). Exported for unit tests.
const TENANT_CONTEXT_SCRIPT = 'tenant-context.py'
const TENANT_SKILL_GATE_SCRIPT = 'tenant-skill-gate.py'
export const TENANT_SKILL_GATE_MATCHER = 'Skill|Read|Edit|Write|NotebookEdit|Glob|Grep|Bash'

export function tenantHookCommand(scriptPath: string): string {
  const name = scriptPath.split('/').pop() ?? scriptPath
  const miss = `${name.replace(/\.py$/, '')}: python3 not found -- DENY`
  return `command -v python3 >/dev/null 2>&1 || { echo '${miss}' >&2; exit 2; }; python3 "${scriptPath}"`
}

function tenantHookCommands(): { context: string; gate: string } {
  return {
    context: tenantHookCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', TENANT_CONTEXT_SCRIPT)),
    gate: tenantHookCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', TENANT_SKILL_GATE_SCRIPT)),
  }
}

export function injectTenantHooks(existing: Record<string, unknown>): void {
  const { context, gate } = tenantHookCommands()
  // Registration guard: a /tmp or missing path must never enter shared settings.
  if (isUnsafeHookCommand(context) || isUnsafeHookCommand(gate)) return
  const hooks = (existing.hooks && typeof existing.hooks === 'object'
    ? existing.hooks
    : (existing.hooks = {})) as Record<string, unknown>
  const ups = Array.isArray(hooks.UserPromptSubmit) ? (hooks.UserPromptSubmit as unknown[]) : []
  hooks.UserPromptSubmit = [
    ...ups.filter((e) => !JSON.stringify(e).includes(TENANT_CONTEXT_SCRIPT)),
    { hooks: [{ type: 'command', command: context, timeout: 10 }] },
  ]
  const ptu = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : []
  hooks.PreToolUse = [
    ...ptu.filter((e) => !JSON.stringify(e).includes(TENANT_SKILL_GATE_SCRIPT)),
    { matcher: TENANT_SKILL_GATE_MATCHER, hooks: [{ type: 'command', command: gate, timeout: 10, onFailure: GATE_ON_FAILURE }] },
  ]
}

// Idempotent migration: ensure every sub-agent's settings.json carries both tenant hooks. Called at server
// startup next to ensureDestructiveGate so existing agents get them without a respawn. true = file updated.
export function ensureTenantHooks(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureTenantHooks')) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const { context, gate } = tenantHookCommands()
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const upsJson = JSON.stringify(Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : [])
  const ptuEntries = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as Array<{ matcher?: string }> : []
  const gateEntry = ptuEntries.find((e) => JSON.stringify(e).includes(TENANT_SKILL_GATE_SCRIPT))
  if (
    upsJson.includes(TENANT_CONTEXT_SCRIPT) && hookCommandWired(upsJson, context) &&
    gateEntry && gateEntry.matcher === TENANT_SKILL_GATE_MATCHER && hookCommandWired(JSON.stringify(gateEntry), gate)
  ) return false
  if (isUnsafeHookCommand(context) || isUnsafeHookCommand(gate)) return false
  injectTenantHooks(settings)
  mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Idempotent migration: ensure every agent's settings.json carries the egress
// gate hook. Called at server startup (alongside ensureAgentStalenessHook) so
// the hook is applied to both existing and newly-created agents without a full
// respawn. Returns true if the file was updated, false if already wired.
export function ensureEgressGate(name: string): boolean {
  // #1305: the main agent's egress gate is repo-shipped in the tracked project
  // settings (portable, fail-CLOSED `command -v node` form). Writing the
  // machine-pinned node path into ~/.claude/settings.json is exactly what
  // blocked WebFetch in the owner's own unrelated sessions.
  if (refuseMainAgentHookWrite(name, 'ensureEgressGate')) return false
  const settingsPath = agentSettingsPath(name)
  let settings: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  }
  const command = hookCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'egress-gate.mjs'))
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptu = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as unknown[] : []
  // Idempotency: already wired only if an entry references the egress-gate
  // script AND already uses the absolute node binary. A legacy bare-`node`
  // entry (dead on nvm PATHs, exit 127 = silently non-enforcing) must NOT
  // count as wired -- fall through so injectEgressGate replaces it in place.
  const ptuJson = JSON.stringify(ptu)
  if (ptuJson.includes('egress-gate.mjs') && hookCommandWired(ptuJson, command)) return false
  if (isUnsafeHookCommand(command)) return false
  injectEgressGate(settings)
  if (name !== MAIN_AGENT_ID) mkdirSync(join(agentDir(name), '.claude'), { recursive: true })
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Idempotent migration for the EXISTING fleet: the scaffold only rewrites a
// sub-agent's settings on spawn, so without this the parser would reach the
// running agents no sooner than their next respawn. Returns true if written.
// A settings file that is not there is not created: a sub-agent without one
// has never been spawned, and its first spawn writes the hook.
export function ensureBashEgressParser(name: string): boolean {
  if (!agentGetsBashEgressParser(name)) return false
  const settingsPath = agentSettingsPath(name)
  if (!existsSync(settingsPath)) return false
  let settings: Record<string, unknown> = {}
  try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  const command = hookCommand(join(SCRIPTS_DIR, 'scripts', 'hooks', 'bash-egress-parser.mjs'))
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptu = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as unknown[] : []
  // Wired only when the entry carries the CURRENT command under the Bash
  // matcher: a stale node path or a different matcher is silently
  // non-enforcing, so both fall through to an in-place replace.
  const wired = ptu.some((e) => (e as { matcher?: unknown })?.matcher === 'Bash'
    && hookCommandWired(JSON.stringify(e), command))
  if (wired) return false
  if (isUnsafeHookCommand(command)) return false
  injectBashEgressParser(settings)
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// The domains the owner added for this install, from the egress allowlist.
// That file is the owner's gate for outbound calls; the reader's own list used
// to be a SECOND list of the same decision, kept by hand, and the two drifted:
// on 2026-07-29 an install had claude.com on the egress gate but not in the
// reader, so every fetch to it failed with "domain not on allowlist" while the
// operator was looking at an allowlist that said otherwise.
// A hostname the reader may be pointed at. The egress allowlist and the reader
// are edited with different threat models in mind: the egress gate answers "may
// the main agent call this host", where an owner adding their own dashboard or a
// LAN box is ordinary. The reader's list answers "may a fetch target be steered
// here", and that one is the backstop against a fetch being aimed inward -- the
// caller is the main agent, and the main agent is exactly what earlier fetched
// content can influence. So an entry that is fine on the gate is not
// automatically fine here, and the ones that are not are dropped rather than
// inherited silently.
//
// Rejected: IP literals of any kind (a fetch target is a name, and an address
// bypasses the name check entirely), single-label names, and the internal
// suffixes. That covers loopback, RFC1918, link-local (169.254.169.254 is the
// cloud metadata endpoint), `localhost`, `*` and anything with a scheme, port,
// path or space in it.
export function isPublicFetchHost(value: string): boolean {
  const host = value.trim().toLowerCase()
  if (!host || host.length > 253) return false
  if (/[^a-z0-9.-]/.test(host)) return false          // scheme, port, path, wildcard, space
  if (host.startsWith('.') || host.endsWith('.')) return false
  if (host.startsWith('-') || host.endsWith('-')) return false
  if (/^\d+(\.\d+)*$/.test(host)) return false        // IPv4 literal or a bare number
  const labels = host.split('.')
  if (labels.length < 2) return false                 // single label: localhost and friends
  if (labels.some((l) => !l || l.length > 63 || l.startsWith('-') || l.endsWith('-'))) return false
  const INTERNAL_SUFFIX = ['local', 'internal', 'localdomain', 'lan', 'intranet', 'home', 'arpa', 'test', 'invalid', 'localhost', 'svc', 'cluster']
  if (INTERNAL_SUFFIX.includes(labels[labels.length - 1])) return false
  // A public NAME can still resolve inward. Wildcard-DNS services (nip.io,
  // sslip.io and friends) encode the address in the name itself, so
  // 127.0.0.1.nip.io and 192-168-1-50.sslip.io pass every check above and then
  // resolve to loopback/RFC1918. Reaching them needs an allowlist entry, so
  // this is defence-in-depth rather than an open door -- but it is the same
  // class of bypass the literal check already rejects, and it costs one pass.
  if (labels.some((l) => isInwardDashQuad(l))) return false
  for (let i = 0; i + 3 < labels.length; i++) {
    if (isInwardQuad(labels[i], labels[i + 1], labels[i + 2], labels[i + 3])) return false
  }
  return true
}

// True for an IPv4 that points back at us or into a private network. Kept
// narrow on purpose: a PUBLIC address embedded in a name is not a bypass of
// the loopback/RFC1918 guard, and rejecting every numeric label would break
// legitimate hosts.
function isInwardIPv4(o: number[]): boolean {
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = o
  if (a === 0 || a === 127) return true                      // this-host, loopback
  if (a === 10) return true                                  // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true           // RFC1918
  if (a === 192 && b === 168) return true                    // RFC1918
  if (a === 169 && b === 254) return true                    // link-local, cloud metadata
  if (a === 100 && b >= 64 && b <= 127) return true          // CGNAT
  return false
}

function isInwardQuad(a: string, b: string, c: string, d: string): boolean {
  const parts = [a, b, c, d]
  if (!parts.every((p) => /^\d{1,3}$/.test(p))) return false
  return isInwardIPv4(parts.map((p) => parseInt(p, 10)))
}

function isInwardDashQuad(label: string): boolean {
  const m = label.match(/^(\d{1,3})-(\d{1,3})-(\d{1,3})-(\d{1,3})$/)
  if (!m) return false
  return isInwardIPv4(m.slice(1).map((p) => parseInt(p, 10)))
}

export function ownerAllowedDomains(storeDir = STORE_DIR): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(storeDir, 'egress-allowlist.json'), 'utf-8'))
    const list = Array.isArray(raw?.domains) ? raw.domains : []
    return list.filter((d: unknown): d is string => typeof d === 'string')
      .map((d: string) => d.trim())
      .filter((d: string) => isPublicFetchHost(d))
  } catch {
    return []   // no file, unreadable, or malformed: ship the template as-is
  }
}

// DB-backed replacement for ownerAllowedDomains(), used at the real
// ensureQuarantineReader() call site now that the operator's domain list
// lives in egress_allowlist (migration 0056, #985/#984) rather than
// store/egress-allowlist.json. ownerAllowedDomains() itself is left
// unchanged -- it stays the degraded-mode fallback below, keeps its own
// (heavily pinned, #797-derived) test coverage meaningful, and remains the
// read path the WebFetch egress-gate hook uses when it cannot reach this
// process's DB (the hook runs outside this process; see decision D1, #985
// plan doc).
export async function ownerAllowedDomainsFromDb(storeDir = STORE_DIR): Promise<string[]> {
  try {
    return (await listEgressAllowlistValues('domain'))
      .map((d) => d.trim())
      .filter((d) => isPublicFetchHost(d))
  } catch {
    return ownerAllowedDomains(storeDir)
  }
}

// Render the reader definition: the template's shipped feeds, plus the domains
// the owner allowed on this install. Pure, so the tests drive the same string
// the deploy writes.
//
// Marker-delimited so a re-render replaces the previous block instead of
// stacking copies, and so a reader can see which lines are per-install.
export function renderQuarantineReader(template: string, domains: string[]): string {
  const BEGIN = '<!-- BEGIN PER-INSTALL DOMAINS (from store/egress-allowlist.json) -->'
  const END = '<!-- END PER-INSTALL DOMAINS -->'
  // Strip a previous block by literal position, NOT with a regex: the markers
  // contain parentheses, dots and a slash, and an unescaped RegExp turns
  // "(from store/egress-allowlist.json)" into a capture group that never
  // matches the literal text. First version of this shipped that bug and the
  // revoke test caught it.
  let stripped = template
  const b = stripped.indexOf(BEGIN)
  if (b >= 0) {
    const e = stripped.indexOf(END, b)
    if (e > b) {
      const from = b > 0 && stripped[b - 1] === '\n' ? b - 1 : b
      stripped = stripped.slice(0, from) + stripped.slice(e + END.length)
    }
  }
  const already = new Set(
    [...stripped.matchAll(/^- `([^`]+)`/gm)].map((m) => m[1].toLowerCase()))
  const extra = domains.filter((d) => !already.has(d.toLowerCase()))
  if (!extra.length) return stripped
  const block = [BEGIN, ...extra.map((d) => `- \`${d}\``), END].join('\n')
  // Anchor on the LAST bullet inside the Domain restriction section, not on the
  // last bullet in the file: the moment a backtick-bullet appears in any later
  // section, a file-wide anchor would silently relocate the per-install block
  // there. Raised in review on #797.
  const headingRx = /^##\s+Domain restriction\s*$/m
  const heading = headingRx.exec(stripped)
  const sectionStart = heading ? (heading.index ?? 0) + heading[0].length : 0
  const nextHeading = /^##\s+/m.exec(stripped.slice(sectionStart))
  const sectionEnd = nextHeading ? sectionStart + (nextHeading.index ?? 0) : stripped.length
  const section = stripped.slice(sectionStart, sectionEnd)
  const bullets = [...section.matchAll(/^- `[^`]+`.*$/gm)]
  if (!bullets.length) return stripped
  const last = bullets[bullets.length - 1]
  const at = sectionStart + (last.index ?? 0) + last[0].length
  return `${stripped.slice(0, at)}\n${block}${stripped.slice(at)}`
}

// Idempotent migration: ensure a sub-agent's email-send + self-pace gate hook
// commands use the absolute node binary (HOOK_NODE_BIN). Legacy entries wrote a
// bare `node`, which is missing from the non-interactive hook PATH on nvm
// installs -- exit 127 counts as a non-blocking hook error, so those gates were
// silently non-enforcing. Called at server startup (alongside ensureEgressGate).
// NOTE: a running session does NOT re-read settings.json -- the rewritten
// command takes effect at that agent's next (re)spawn; this call only makes
// the migration zero-touch, not instantaneous.
// Returns true if the file was updated, false if already correct.
export function ensureGovernanceGateCommands(name: string): boolean {
  if (name === MAIN_AGENT_ID) return false
  const settingsPath = agentSettingsPath(name)
  if (!existsSync(settingsPath)) return false
  let settings: Record<string, unknown> = {}
  try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  const emailCmd = hookCommand(join(SCRIPTS_DIR, 'scripts', 'email-send-gate.mjs'))
  const paceCmd = hookCommand(join(SCRIPTS_DIR, 'scripts', 'self-pace-gate.mjs'))
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : {}
  const ptuJson = JSON.stringify(Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [])
  const needEmail = agentGetsEmailGate(name) && !hookCommandWired(ptuJson, emailCmd)
  // A wired self-pace entry whose matcher predates MultiEdit never fires on a MultiEdit call, so the
  // allowlist / schedule-store file-tool checks are skipped for it: re-inject to widen the matcher.
  const ptuEntries = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as Array<{ matcher?: unknown }> : []
  const paceMatcherStale = ptuEntries.some((e) => JSON.stringify(e).includes('self-pace-gate.mjs')
    && !String(e?.matcher ?? '').includes('MultiEdit'))
  const needPace = agentGetsGovernanceGates(name) && (!hookCommandWired(ptuJson, paceCmd) || paceMatcherStale)
  if (!needEmail && !needPace) return false
  // The injectors dedupe by script basename, so a stale bare-`node` entry is
  // replaced in place rather than accumulated.
  if (needEmail) injectEmailSendGate(settings)
  if (needPace) injectSelfPaceGate(settings)
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Idempotent migration: widen the skill-usage-capture PostToolUse matcher from `Skill|Read` to
// `Skill|Read|Bash`. The hook now also logs a skill's scripts run from Bash, a `cat` of a skill file and a
// GET of the skills API, but a settings.json written before that keeps the older matcher, and a hook whose
// matcher never selects Bash never sees those calls. ensureAgentHooks cannot do it: it only adds a template
// command that is missing, and this command is already wired (under the older matcher).
//
// An entry that carries other hooks next to the capture hook is split: widening it in place would also run
// those hooks on every Bash call. An entry with no matcher already matches everything and is left alone.
// Sub-agents only: the main agent's entry lives in the tracked project settings, which ship the new matcher.
// Takes effect at the agent's next (re)spawn; a running session does not re-read settings.json.
// Returns true if the file was updated.
export const SKILL_USAGE_HOOK_SCRIPT = 'skill-usage-capture.py'

function matcherHasBash(matcher: string): boolean {
  return matcher.split('|').map((p) => p.trim()).includes('Bash')
}

export function ensureSkillUsageMatcher(name: string): boolean {
  if (refuseMainAgentHookWrite(name, 'ensureSkillUsageMatcher')) return false
  const settingsPath = agentSettingsPath(name)
  if (!existsSync(settingsPath)) return false
  let settings: Record<string, unknown> = {}
  try { settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) } catch { return false }
  const hooks = (settings.hooks && typeof settings.hooks === 'object')
    ? settings.hooks as Record<string, unknown>
    : null
  if (!hooks || !Array.isArray(hooks.PostToolUse)) return false
  type Entry = { matcher?: unknown; hooks?: Array<{ command?: unknown }> }
  const isCapture = (h: { command?: unknown }) => typeof h?.command === 'string' && h.command.includes(SKILL_USAGE_HOOK_SCRIPT)
  const ptu = hooks.PostToolUse as Entry[]
  const split: Entry[] = []
  let changed = false
  for (const entry of ptu) {
    if (!entry || typeof entry.matcher !== 'string' || matcherHasBash(entry.matcher)) continue
    const own = Array.isArray(entry.hooks) ? entry.hooks.filter(isCapture) : []
    if (own.length === 0) continue
    const widened = `${entry.matcher}|Bash`
    if (own.length === entry.hooks!.length) {
      entry.matcher = widened
    } else {
      entry.hooks = entry.hooks!.filter((h) => !isCapture(h))
      split.push({ matcher: widened, hooks: own })
    }
    changed = true
  }
  if (!changed) return false
  ptu.push(...split)
  atomicWriteFileSync(settingsPath, JSON.stringify(settings, null, 2))
  return true
}

// Deploy the quarantine-reader sub-agent definition to an agent's
// .claude/agents/ directory. The template lives in templates/sub-agents/
// (tracked in git); the deployed copies are per-install runtime state.
//
// Writes when the rendered content differs from what is on disk, in EITHER
// direction. The previous docstring claimed "only when the template is newer",
// but the code compared contents, so a hand-edited deployed file was silently
// reverted at the next boot -- which is how an owner-approved domain
// disappeared on 2026-07-30. Now the owner's domains are an INPUT to the
// render, so a re-render preserves the decision instead of erasing it.
// Returns true if the file was written, false if already up-to-date.
export async function ensureQuarantineReader(name: string): Promise<boolean> {
  const tplPath = join(PROJECT_ROOT, 'templates', 'sub-agents', 'quarantine-reader.md')
  if (!existsSync(tplPath)) return false
  let destDir: string
  if (name === MAIN_AGENT_ID) {
    destDir = join(homedir(), '.claude', 'agents')
  } else {
    destDir = join(agentDir(name), '.claude', 'agents')
  }
  mkdirSync(destDir, { recursive: true })
  const destPath = join(destDir, 'quarantine-reader.md')
  let rendered: string
  try {
    rendered = renderQuarantineReader(readFileSync(tplPath, 'utf-8'), await ownerAllowedDomainsFromDb())
  } catch {
    return false
  }
  if (existsSync(destPath)) {
    try {
      if (readFileSync(destPath, 'utf-8') === rendered) return false
    } catch { /* fall through to re-write */ }
  }
  writeFileSync(destPath, rendered)
  return true
}

// Copy the repo's `scheduled-tasks/<task>/task-config.json` to the
// destination with the `agent` field rewritten to the host's
// MAIN_AGENT_ID. The repo-side configs ship with `"agent": "marveen"`
// hardcoded (canonical default in src/config.ts) so a non-marveen
// install would otherwise scaffold tasks bound to an agent that does
// not exist and the scheduler would fire silently into the void on
// every tick. All other files in the task directory (SKILL.md, etc.)
// are byte-identical copies as before.
//
// The rewrite is conservative: it only touches the `agent` field, and
// only when the parsed JSON has one. A malformed task-config.json
// falls back to copyFileSync so the seed does not lose its file --
// the operator can then inspect and fix the JSON, rather than the
// scaffold silently dropping the task.
function copyTaskConfigWithAgentRewrite(srcPath: string, destPath: string): void {
  try {
    const raw = readFileSync(srcPath, 'utf-8')
    const cfg = JSON.parse(raw) as Record<string, unknown>
    if (typeof cfg.agent === 'string') {
      cfg.agent = MAIN_AGENT_ID
    }
    atomicWriteFileSync(destPath, JSON.stringify(cfg, null, 2) + '\n')
  } catch {
    // Malformed or unreadable: fall back to a byte copy so the file is
    // still seeded and the operator gets a chance to fix it.
    copyFileSync(srcPath, destPath)
  }
}

export function ensureDefaultScheduledTasks(): void {
  const repoTasks = join(PROJECT_ROOT, 'scheduled-tasks')
  if (!existsSync(repoTasks)) return
  const destRoot = join(homedir(), '.claude', 'scheduled-tasks')
  mkdirSync(destRoot, { recursive: true })

  for (const taskName of readdirSync(repoTasks)) {
    const src = join(repoTasks, taskName)
    const dest = join(destRoot, taskName)
    if (!statSync(src).isDirectory()) continue
    if (existsSync(dest)) continue
    mkdirSync(dest, { recursive: true })
    for (const file of readdirSync(src)) {
      const srcFile = join(src, file)
      const destFile = join(dest, file)
      // Seeded task dirs are flat; skip any nested directory rather than
      // letting readFileSync/copyFileSync throw EISDIR and abort the whole
      // seed for every remaining task.
      if (statSync(srcFile).isDirectory()) continue
      if (file === 'task-config.json') {
        copyTaskConfigWithAgentRewrite(srcFile, destFile)
      } else {
        // Substitute the identity placeholders (same set the install scripts
        // sed) so a template's SKILL.md never seeds a foreign absolute path or
        // name into the user's task. Binary/unreadable -> fall back to a copy.
        try {
          writeFileSync(destFile, resolveTemplatePlaceholders(readFileSync(srcFile, 'utf-8')))
        } catch {
          copyFileSync(srcFile, destFile)
        }
      }
    }
  }
}

export async function scaffoldAgentDir(name: string) {
  const dir = agentDir(name)
  mkdirSync(join(dir, '.claude', 'skills'), { recursive: true })
  mkdirSync(join(dir, '.claude', 'hooks'), { recursive: true })
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true })
  mkdirSync(channelStateDir(CHANNEL_PROVIDER, dir), { recursive: true })
  mkdirSync(join(dir, 'memory'), { recursive: true })

  // Deploy the quarantine-reader sub-agent definition from the template so every
  // scaffolded agent can use it for safe web/RSS fetching without calling WebFetch
  // directly in the main context (where untrusted content would run as instructions).
  await ensureQuarantineReader(name)

  // Initialize empty files if they don't exist
  const memoryMd = join(dir, 'memory', 'MEMORY.md')
  if (!existsSync(memoryMd)) writeFileSync(memoryMd, '')
  const mcpJson = join(dir, '.mcp.json')
  if (!existsSync(mcpJson)) {
    // Copy shared MCP config so agents get access to common tools (e.g. aiam-blog)
    const sharedMcp = join(PROJECT_ROOT, '.mcp.json')
    if (existsSync(sharedMcp)) {
      copyFileSync(sharedMcp, mcpJson)
    } else {
      // Valid empty shape -- `claude /doctor` rejects plain "{}"
      atomicWriteFileSync(mcpJson, JSON.stringify({ mcpServers: {} }, null, 2))
    }
  }
  // Seed settings.json from template so the agent gets the PreCompact
  // hook (memory save + skill reflection) out of the box. Only if the
  // file doesn't exist yet -- user edits and later profile writes stay.
  const settingsJson = join(dir, '.claude', 'settings.json')
  if (!existsSync(settingsJson)) {
    const tplPath = join(PROJECT_ROOT, 'templates', 'settings.json.template')
    if (existsSync(tplPath)) {
      const resolved = resolveTemplatePlaceholders(readFileSync(tplPath, 'utf-8'))
      atomicWriteFileSync(settingsJson, resolved)
    }
  }
}
