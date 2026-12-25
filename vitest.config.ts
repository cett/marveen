import { defineConfig, configDefaults } from 'vitest/config'
import { execSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { PORTED } from './src/__tests__/helpers/pg-modules.js'
import { COVERAGE_EXCLUDE, COVERAGE_INCLUDE, coveragePartReporters, isCoveragePart } from './src/__tests__/helpers/coverage-part.js'

// Resolve the main working tree root regardless of whether vitest is run from a
// git worktree in /tmp. `git rev-parse --git-common-dir` always returns the main
// repo's .git directory (absolute when called from a linked worktree, relative
// ".git" when called from the main tree). resolve() normalises both cases to an
// absolute path; dirname then strips the trailing /.git component.
// This value is injected as MARVEEN_SCRIPTS_DIR so that agent-scaffold.ts resolves
// hook-script paths to the real repo (not the /tmp worktree), keeping
// isUnsafeHookCommand from blocking every inject* call in tests. PROJECT_ROOT is
// deliberately left pointing at the worktree so agent-config lookups stay isolated.
const gitCommonDir = resolve(execSync('git rev-parse --git-common-dir').toString().trim())
const mainRepoRoot = dirname(gitCommonDir)

// A push measures coverage in two parts and enforces the thresholds on their union (helpers/coverage-part.ts).
const coveragePart = isCoveragePart('default')

// The Playwright smoke suite (tests/smoke/**) is driven by `npm run smoke`
// (playwright.config.ts), not by `vitest run`. Playwright's test() API throws
// when collected under vitest, which fails the unit gate. Keep all vitest
// defaults; only carve out the e2e directory.
// dist/** is excluded so that `npm run build` (tsc) compiling tests into
// dist/__tests__/ does not cause vitest to double-run the compiled JS copies,
// which would fail (compiled tests import relative .ts sources that don't
// exist under dist/).
export default defineConfig({
  test: {
    env: {
      MARVEEN_SCRIPTS_DIR: mainRepoRoot,
    },
    // 'agents/**' and '.channels-config/**' are excluded because a shared working
    // tree (multiple fleet agents checking out worktrees/config under this repo
    // root) otherwise gets picked up by vitest's default glob, causing spurious
    // failures from other agents' Playwright/config files (#807).
    // 'src/**/*.pg.test.ts' are the PostgreSQL tests: they need a server (MARVEEN_PG_TEST_URL) and run through
    // `npm run test:pg` (vitest.pg.config.ts) and the pg-parity CI job, so the default suite carries no test that
    // skips when no server is there.
    // 'tools/qa/fixture/**' holds the scanner fixture (tools/qa/check-scanners.mjs reads it as source text, on
    // purpose with a test file whose `expect` is not imported): it is data for the scanners, not a suite, and a
    // full run would pick it up and fail with "expect is not defined".
    // PORTED (src/__tests__/helpers/pg-modules.ts): the PostgreSQL module files run only in the PG module run
    // (npm run test:pg-modules, which needs MARVEEN_PG_TEST_URL), not in the default suite on SQLite.
    exclude: [...configDefaults.exclude, 'tests/smoke/**', 'dist/**', 'agents/**', '.channels-config/**', 'tools/qa/fixture/**', 'tools/codemod/fixture/**', 'src/**/*.pg.test.ts', 'scripts/**/*.pg.test.ts', ...PORTED],
    // Default 5 s is too tight for DB-heavy tests in a fully-parallel suite run.
    // Affected tests pass in isolation; the timeout is a concurrency artefact.
    testTimeout: 15000,
    ...(coveragePart ? { reporters: coveragePartReporters('default') } : {}),
    // `coverage` must live under `test` -- it was previously a top-level sibling
    // of `test`, which vitest 4.x silently ignores (no error, no warning), so
    // the configured thresholds never actually enforced. `npm run coverage`
    // always exited 0 regardless of the measured percentages.
    coverage: {
      provider: 'v8',
      reporter: coveragePart ? ['text-summary'] : ['text', 'html', 'json-summary'],
      reportsDirectory: 'coverage',
      // Only measure backend TypeScript; web/modules/*.js is browser-only JS
      // and cannot be instrumented by vitest (would show 0% and break the gate).
      include: [...COVERAGE_INCLUDE],
      exclude: [...COVERAGE_EXCLUDE],
      // Ratchet floor, re-measured for #751 (backend coverage -> 85%, one
      // feature branch for the whole gradual series -- Jonas's call, keep
      // adding steps here rather than opening a PR per module). Steps so
      // far: src/web/routes/fleet-q.ts, src/web/routes/docs.ts,
      // src/web/routes/agent-taskstate.ts, src/web/routes/fleet.ts
      // (export/import), src/web/routes/spans.ts, src/web/routes/status.ts,
      // src/web/routes/backups.ts, src/web/routes/ideas.ts,
      // src/web/routes/profiles.ts, src/web/routes/connectors-hu.ts,
      // src/web/routes/agent-conversation.ts, src/web/routes/agents-skills.ts,
      // src/web/routes/onboarding.ts (18% -> ~93%),
      // src/web/routes/background-tasks.ts (22.76% -> 72.35% statements,
      // covering the GET list/by-id, DELETE, validation, and
      // sweepOrphanedBackgroundTasks paths that only had 2 POST-error tests
      // before), and (this step) src/web/routes/tool-log.ts (40.74% -> 100%,
      // the GET recent-calls and GET analyze routes had zero route-level
      // tests -- only the POST/OTel-span write path was covered) and
      // src/web/routes/skill-usage.ts (58.36% file-level per the prior
      // measurement, but its own POST and GET-recent-rows routes had zero
      // route-level tests -- only summary/stats were covered plus
      // standalone schema tests that never call the handler; now 100%
      // statements / 97.14% branches), and (this step)
      // src/web/routes/updates.ts (28.96% -> 86.89% statements / 86.95%
      // branches -- GET /api/updates, GET /api/updates/status,
      // POST /api/updates/diagnose, and every previously-untested
      // POST /api/updates/apply branch (lock-write-failed, EEXIST retry-race
      // vs retry-lock-write-failed, preflight crash, dirty-tree+autoStash,
      // store-unwritable, the happy path, and the async spawn error handler)
      // now have route-level tests; only the pf/git inline closures passed
      // into the already-mocked checkNoConcurrentUpdate/checkUpdatePreflight
      // remain uncovered by design, since those are dead code paths from
      // this file's own tests' point of view). Local baseline after this
      // step: statements 65.19%, branches 64.51%, functions 65.63%,
      // lines 66.61%. Floor left UNCHANGED that step: updates.ts is only
      // 302 of ~24.5k total statements, so even its ~58-point jump moved the
      // global baseline by well under half a point. And (this step)
      // src/web/routes/connectors.ts (26.6% -> 89.64% statements / 81.77%
      // branches -- the lowest-coverage route file left, and the largest at
      // 898 lines: GET /api/connectors (the full plugin/.mcp.json/mcp-list-
      // cache/agent/agent-project/external-project listing), connector
      // detail/add/delete/assign, external-paths and github-repos CRUD,
      // GET /api/mcp-catalog installed-detection (cache match + configMatch-
      // via-.mcp.json fallback), catalog install/uninstall success paths,
      // and the entire previously-untested Vault section -- secrets CRUD
      // with the admin-vs-tenant-scoped access guard, bindings (explicit
      // targets and serverName-derived targets), sync, scan, and import --
      // plus GET /api/ollama/models. atomic-write.js is mocked so success
      // paths that persist to disk (add/delete/assign) never touch the real
      // filesystem. Local baseline after this step: statements 66.61%,
      // branches 65.64%, functions 65.92%, lines 68.15% -- a materially
      // bigger jump than prior steps since connectors.ts is a large file, so
      // the floor moved up that step (a modest +1 on each metric). And (this
      // step) src/web/routes/voice.ts (30.8% -> 91.91% statements / 85.62%
      // branches -- GET /api/voice/directive's full responseMode matrix
      // (text/voice/auto x audio/non-audio, plus the non-fatal STT-failure
      // path), GET /api/voice/modality + POST .../modality/set success,
      // GET /api/voice/status (installed voice list filtered by which .onnx
      // files exist), POST /api/voice/stt and /api/voice/tts success +
      // failure (including the ok=/id= stdout parsing and the unknown/
      // missing-onnx voice_model 400s), and POST /api/voice/install
      // (already-installed, deps-missing sudo hint, and the background-
      // install start). A fake ChildProcess (stdout/stderr EventEmitters +
      // a delayed 'close') drives runProc()'s spawn() calls; the
      // already-running install race and the async child 'error' handler
      // are left uncovered by design -- flaky to set up deterministically
      // for a module-level in-flight flag, low value. Local baseline after
      // this step: statements 67.11%, branches 66.18%, functions 66.29%,
      // lines 68.65%. Floor left UNCHANGED this step: voice.ts is only 321
      // lines, a small increment against ~24.5k total statements -- the
      // existing buffer comfortably covers it. And (this step)
      // src/web/routes/daily-log.ts (45% -> 100% statements / 18.18% ->
      // 100% branches -- the route handler itself had zero direct tests;
      // the partial baseline came from other suites exercising it
      // indirectly through db.js. Now covers the POST content-validation
      // 400, the agent_id-omitted fallback to MAIN_AGENT_ID on both verbs,
      // GET's date-omitted default-to-today, and GET /dates for an
      // agent with no entries). Local baseline after this step: statements
      // 67.16%, branches 66.28%, functions 66.29%, lines 68.7%. Floor left
      // UNCHANGED: daily-log.ts is only 18 lines, negligible against the
      // ~24.5k total. And (this step) src/web/routes/vault-ssh-keys.ts
      // (50.42% -> 97.47% statements / 51.57% -> 87.36% branches -- only
      // touched before via the fleet-transfer export/import bundle path,
      // never through the route handler itself. Now covers GET's tenant
      // scoping (non-admin own-tenant-only, admin global vs ?tenant=
      // narrowed), POST's label/username validation and generate+store
      // flow (including the non-admin tenant_id-spoof-ignored and the
      // admin explicit-tenant_id cases), POST /import's key-type
      // autodetection across ed25519/rsa/ecdsa/unknown prefixes and its
      // invalid-key 400, the standalone exported extractPublicKeyFromVault
      // helper (missing-secret short-circuit and the happy path), the
      // public-key lookup and DELETE routes' 404-not-403 cross-tenant
      // guard, and the unmatched-method-under-prefix fallthrough. A few
      // deep error-shape branches (malformed-body 500s share one assertion
      // style with prior steps) are left uncovered by design). Local
      // baseline after this step: statements 67.38%, branches 66.47%,
      // functions 66.32%, lines 68.95%. Floor left UNCHANGED:
      // vault-ssh-keys.ts is only 219 lines, a small increment against the
      // ~24.5k total. And (this step) src/web/routes/schedules.ts
      // (56.8% -> 88.71% statements / 64.35% -> 83.33% branches -- the
      // lowest-coverage route file left after step 15, and a decent-sized
      // one (357 lines): GET /api/schedules/agents (main + sub-agent
      // avatar-URL shape), the two AI-backed routes expand-questions and
      // expand-prompt (missing-prompt 400, success parse/code-fence-strip,
      // and the runAgent-throws 500 path for each), GET /api/schedules'
      // file-mode branch (listScheduledTasksFromFiles when countSchedules
      // is 0 -- previously only the DB-mode branch had tests), POST's
      // request-body-too-large 413, PUT's full file-mode success/413/
      // invalid-cron paths (previously only its not_found shape was
      // tested) plus a DB-mode cross-tenant-blocked case, POST /toggle's
      // file-mode on-disk-config branch (previously only DB-mode), POST
      // /run's success path (previously only its failure shapes), and the
      // previously fully-untested GET /pending, GET /:name/runs success,
      // and DELETE /pending/:id success routes. Five accumulated steps
      // (12-15) left the floor unchanged citing small file size each time,
      // widening the gap between the enforced floor and the real
      // measurement well past the usual ~1.5pt buffer -- ratchet it back
      // down to a normal buffer now that a sizeable file closed most of
      // that gap. Local baseline after this step: statements 68.35%,
      // branches 67.03%, functions 67.35%, lines 69.89%. Raise only once
      // the level actually reached clearly supports it, never round up
      // ahead of the measurement. Ratchet up further as more steps land in
      // this branch. And (this step, branched independently off develop at
      // the same commit as the schedules.ts step above -- rebased here after
      // that step merged first) src/web/routes/vault-ssh.ts (56.84% ->
      // 95.89% statements / 55.31% -> 90.07% branches -- the SSH *server*
      // inventory route, distinct from vault-ssh-keys.ts's key pool
      // (step 15); previously untouched by any route-level test. Now covers
      // GET's tenant scoping (non-admin own-tenant-only, admin global vs
      // ?tenant= narrowed) and API shape, POST's required-field 400,
      // slugify-derived id, the invalid_value 400 when no valid id can be
      // derived from name or host, the id conflict 409, and the non-admin
      // spoof-ignored / admin explicit tenant_id cases, PUT's cross-tenant
      // 404, field patching, sshKeyId assign/unassign (including the
      // not-found 404 for an unknown key), DELETE's cross-tenant 404 and
      // success path, POST /generate-key's full flow (key generation,
      // assignment, vault storage under the server's own tenant, username
      // override, malformed-body fallback to the default username, and the
      // ssh-keygen-failure 500), and GET /public-key's no-key-assigned 404,
      // cross-tenant 404, and success path. Combined local baseline after
      // both this step and the schedules.ts step above: statements
      // 68.58%, branches 67.3%, functions 67.39%, lines 70.08%. Floor left
      // UNCHANGED: vault-ssh.ts is only 146 statements, a small increment
      // against the ~24.8k total -- the existing buffer (widened by the
      // schedules.ts step above) comfortably covers it. And (this step)
      // src/web/routes/settings.ts (60% -> 100% statements / 75% -> 100%
      // branches -- a small (40-statement) generic settings-registry
      // route. settings-routes-b12.test.ts already covered POST's three
      // error shapes (setOverride-fails 500, missing-key 400, invalid-value
      // 400) as mutation-guard tests; this step adds GET (including the
      // secret:true row-filtering), POST's not_found (unknown key) and
      // forbidden (secret key) guards, the success path (old-value lookup,
      // setStoreWriteActor/logConfigChange side effects, actor defaulting to
      // "dashboard" vs an explicit actor, requiresRestart passthrough), and
      // the outer try/catch's malformed-JSON 500). Local baseline after this
      // step: statements 68.65%, branches 67.34%, functions 67.46%, lines
      // 70.15%. Floor left UNCHANGED: settings.ts is only 40 statements,
      // negligible against the ~24.8k total. Raise only once the level
      // actually reached clearly supports it, never round up ahead of the
      // measurement. Ratchet up further as more steps land in this branch.
      // And (this step) src/web/routes/agent-terminal.ts (68.61% -> 97.81%
      // statements / 88.88% branches -- the SSE stream handler (pane/stream),
      // keystroke-injection (/keys), and login-sequence (/login) endpoints had
      // only error-shape tests previously; this step adds all success-path
      // coverage for: terminal-input toggle GET/POST, SSE stream initiation
      // and data transmission with close-handling, keystroke injection with
      // literal and special keys and long-paste truncation, and login sequence
      // stepping through multiple phases with the loginSequence mock and
      // tmux-integration test). The stream-close and write-error paths remain
      // uncovered by design -- fragile to deterministically mock without race
      // conditions. Local baseline after this step: statements 69.46%, branches
      // 68.17%, functions 67.71%, lines 70.81%. Floor raised to match the
      // measured value minus a modest ~1.5pt buffer. And (this step)
      // src/web/vault-bindings.ts (2.33% -> 96.49% statements / 84.14% branches
      // -- previously only exercised indirectly via connectors-routes.test.ts,
      // which mocks the whole module, so none of its own binding CRUD, MCP-file
      // path collection, sensitive-value scanning, or sync/unsync file-rewrite
      // logic had a direct test. Now covers getBindings/addBinding (insert and
      // update-in-place)/removeBinding, removeBindingsForSecret (per-target
      // strip + conditional unwrap, missing-env-block skip, malformed-target
      // swallow), collectAllMcpFilePaths (project/user/per-agent/per-agent-
      // project/external sources), scanMcpConfigs (sensitive key+value
      // matching, vault: passthrough, non-sensitive value patterns,
      // already-in-vault detection, malformed-file skip), syncSecret
      // (no-bindings/secret-not-found/success-with-wrap/url-server-no-wrap/
      // server-not-found/per-target-failure), unsyncBinding, and syncAllBindings.
      // A few narrow branches (statSync non-directory skip, unwrapCommand's
      // already-unwrapped no-op, maskValue's <=6-char branch which
      // looksLikeSensitiveValue's own length>=8 gate makes unreachable from any
      // public entry point) are left uncovered by design. Steps 22-28 (this
      // branch's predecessors, folded into develop without a comment entry
      // each) had already widened the floor-to-measured gap; this step's own
      // increment closes it further. Local baseline after this step:
      // statements 71.36%, branches 69.77%, functions 70.44%, lines 72.73%.
      // Floor raised to match the measured value minus a modest ~1.5pt buffer.
      //
      // Since the PORTED files run on PostgreSQL only, a push measures the default suite and the PG module run
      // together: the thresholds apply to the merged report (job `coverage`), not to either part alone.
      thresholds: coveragePart
        ? undefined
        : {
            statements: 69,
            branches: 68,
            functions: 68,
            lines: 71,
          },
    },
  },
})
