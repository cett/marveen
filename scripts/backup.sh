#!/usr/bin/env bash
# Backup of the installation.
#
# The archive has two top-level groups so a restore is unambiguous about
# where each file belongs (see docs/user-guide/en/22-operations.md, "Backup and restore"):
#
#   THE DATABASE IS NOT IN THE ARCHIVE. The data lives in PostgreSQL; its restore point is fleet-<stamp>.dump, written
#   by this script beside the archive on a PostgreSQL install (scripts/pg-restore-point.sh). A run without it exits 4
#   (docs/user-guide/en/22-operations.md). An install that still holds a SQLite database and is not configured for
#   PostgreSQL is refused (exit 2): back it up from the last-sqlite-build tag.
#
#   repo/   -> extract under the project root (this repo)
#     NOT in the archive, on purpose: the per-agent tokens (agents/*/.agent-token, the main agent's
#     .agent-token in the project root), store/.operator-token and the shared dashboard token
#     (store/.dashboard-token). They are re-issuable and a backup does not need them; the shared one
#     must not be here at all, because a restored copy would bring a rotated-away token back to life.
#     After a restore run `npm run agent-tokens -- issue`, `npm run agent-tokens -- issue-operator`,
#     `npm run agent-tokens -- rotate-shared` and `npm run agent-tokens -- check`; scripts/doctor.sh
#     reports a missing or stale one.
#     store/vault.json         (ENCRYPTED secret vault; the key is NOT in this archive)
#     .env                     (project root secrets)
#     scheduled-tasks.json     (legacy, if present)
#     assets/meetings/**       (meeting transcripts/memos)
#     agents/*/CLAUDE.md, SOUL.md, .mcp.json
#     agents/*/.claude/channels/{telegram,slack,discord}/.env, access.json
#     agents/*/memory/**                                  (per-agent memory dir)
#     (auto-memory <config>/projects/*/memory/** lives wherever the `projects`
#      dirs really point -- see below: usually the shared home/ copy)
#
#   home/   -> extract under $HOME
#     .claude/skills/**            (the self-built skill library)
#     .claude/scheduled-tasks/**   (file-based scheduled tasks: SKILL.md + config)
#     .claude/projects/*/memory/** (auto-memory of the main agent, workers and
#                                   sub-agents; the .channels-config/projects and
#                                   agents/*/.claude-config/projects symlinks all
#                                   resolve here, so it is stored once)
#     .claude/channels/*/.env      (MAIN orchestrator channel token)
#     .claude/channels/*/access.json, invites.json, approved/**  (pairing state)
#     Library/LaunchAgents/com.<MAIN_AGENT_ID>.*.plist (launchd jobs)
#
# Vault master key: kept OUT of the archive on purpose. Whoever holds the
# archive AND the key can decrypt store/vault.json, so the key goes to a
# separate 0600 file next to it (backups/fleet-archive-YYYYmmdd-HHMMSS.vault-key)
# that the operator should store somewhere else. It is read the way
# src/web/vault.ts finds it: macOS Keychain (service com.marveen.vault,
# account master-key) first, then store/.vault-key, then store/.vault-key.migrated
# as a last resort. If vault.json exists but no key can be found, the backup
# still completes and says so loudly (the vault part is then unrestorable).
#
# Output: backups/fleet-archive-YYYYmmdd-HHMMSS.tar.gz
#         backups/fleet-archive-YYYYmmdd-HHMMSS.sha256      (archive checksum)
#         backups/fleet-archive-YYYYmmdd-HHMMSS.vault-key   (only when a vault exists)
# Archives written by older builds (claudeclaw-YYYYmmdd-HHMMSS.tar.gz) are counted, listed and pruned together with these.
# Retention: keeps the most recent archives (the BACKUP_KEEP count, see below), prunes the rest. No valid count: nothing is pruned.
#
# Restore (preserve modes so the 0600 token files stay private):
#   tar -xpzf <archive> -C /tmp/restore        # inspect first
#   then copy repo/* into the project root and home/* into $HOME.
#   the vault key file restores to store/.vault-key (mode 0600) -- or import it
#   into the Keychain WITHOUT putting the key on a command line (argv is visible to other
#   processes via ps): run `security add-generic-password -U -s com.marveen.vault -a master-key -w`
#   with -w as the last option and no value, then paste the key when it prompts.
# Full runbook: docs/user-guide/en/22-operations.md ("Backup and restore", "After a restore: API tokens").

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# A PostgreSQL install: the archive says that the database is not in it (MANIFEST.txt, stderr). See scripts/pg-configured.sh.
# shellcheck source=scripts/pg-configured.sh
. "${REPO_ROOT}/scripts/pg-configured.sh"
# shellcheck source=scripts/lib/portable.sh
. "${REPO_ROOT}/scripts/lib/portable.sh"
# shellcheck source=scripts/pg-restore-point.sh
. "${REPO_ROOT}/scripts/pg-restore-point.sh"
PG_CONFIGURED=0
if pg_configured "${REPO_ROOT}"; then
  PG_CONFIGURED=1
elif [[ -f "${REPO_ROOT}/store/claudeclaw.db" ]]; then
  # Refused before anything is written or pruned: an archive without the database would look like a backup of this install,
  # and its retention would push out the older archives that do hold the data.
  echo "backup: ABORT -- store/claudeclaw.db exists and this install is not configured for PostgreSQL. This build cannot back up a SQLite database: use the last-sqlite-build tag. Nothing was written or pruned." >&2
  exit 2
fi
BACKUP_DIR="${REPO_ROOT}/backups"
STAMP="$(date +%Y%m%d-%H%M%S)"
ARCHIVE="${BACKUP_DIR}/fleet-archive-${STAMP}.tar.gz"
# Retention count. A BACKUP_KEEP set in the shell environment wins. Otherwise the count comes from the stored value, then the
# .env value, then 30: scripts/backup-keep.ts decides it (run through the config runner). When no valid count comes out
# (no database, the one-time settings purge has not run yet, a bad value), the archive is still written and NOT pruned:
# a fallback to 30 could delete archives the operator meant to keep.
KEEP=""
if [[ -n "${BACKUP_KEEP:-}" ]]; then
  KEEP="${BACKUP_KEEP}"
  # Refuse a bad count BEFORE anything is written. 0 would make the retention below prune the archive just written (exit 0,
  # no backup); a non-number breaks the arithmetic after the archive exists; 010 would be read as octal (8). Only a positive
  # whole number without leading zeros is a retention count (an empty BACKUP_KEEP takes the stored or default count below).
  # At most 9 digits: bash arithmetic is 64-bit, so a 19 or 20 digit value passes a bare digit check, wraps in the
  # KEEP + 1 of the retention line below (2^64 becomes 0, so `tail -n +1`), and the retention then deletes EVERY archive
  # and still exits 0. 999999999 is far above any real retention count.
  if ! [[ "${KEEP}" =~ ^[1-9][0-9]{0,8}$ ]]; then
    echo "backup: ABORT -- BACKUP_KEEP must be a positive whole number without leading zeros, at most 9 digits (the default is 30), got '${KEEP}'" >&2
    exit 2
  fi
else
  if [[ -x "${REPO_ROOT}/node_modules/.bin/tsx" ]] && STORE_KEEP="$(cd "${REPO_ROOT}" && "${REPO_ROOT}/node_modules/.bin/tsx" scripts/with-config.ts backup-keep)"; then
    if [[ "${STORE_KEEP}" =~ ^[1-9][0-9]{0,8}$ ]]; then KEEP="${STORE_KEEP}"; fi
  fi
  if [[ -z "${KEEP}" ]]; then
    echo "backup: NOTICE -- no retention this run: no valid BACKUP_KEEP in the database, the .env file or the environment; the archive is kept and nothing is pruned" >&2
  fi
fi
VAULT_KEY_OUT="${ARCHIVE%.tar.gz}.vault-key"
# Keychain item of the vault master key. Keep in sync with src/web/keychain.ts
# (a test pins that). BACKUP_SECURITY_BIN lets tests stub the keychain.
SECURITY_BIN="${BACKUP_SECURITY_BIN:-/usr/bin/security}"
KEYCHAIN_SERVICE="com.marveen.vault"
KEYCHAIN_ACCOUNT="master-key"

# The archive holds the vault, the .env and the channel secrets: the directory is owner-only, a pre-existing one too.
mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"
cd "${REPO_ROOT}"

# --- Build the two path lists (each relative to its own base). -------------
# tar refuses missing entries, which would fail the whole backup on a fresh
# machine (no agents yet) -- so we only list paths that actually exist.
REPOLIST="$(mktemp -t fleet-repo.XXXXXX)"
HOMELIST="$(mktemp -t fleet-home.XXXXXX)"
MANIFEST="$(mktemp -t fleet-manifest.XXXXXX)"
STAGE="$(mktemp -d -t fleet-stage.XXXXXX)"
trap 'rm -f "${REPOLIST}" "${HOMELIST}" "${MANIFEST}"; rm -rf "${STAGE}"' EXIT

# add_if <listfile> <base> <relpath>  -- append relpath when <base>/<relpath> exists.
add_if() {
  local list="$1" base="$2" rel="$3"
  if [[ -e "${base}/${rel}" ]]; then echo "${rel}" >> "${list}"; fi
}

# repo/ group (relative to REPO_ROOT)
add_if "${REPOLIST}" "${REPO_ROOT}" store/vault.json
# the PostgreSQL install marker (P-E): a restore of a PostgreSQL install onto a new machine comes up marked
add_if "${REPOLIST}" "${REPO_ROOT}" store/.pg-installed
add_if "${REPOLIST}" "${REPO_ROOT}" .env
add_if "${REPOLIST}" "${REPO_ROOT}" scheduled-tasks.json
add_if "${REPOLIST}" "${REPO_ROOT}" assets/meetings
# Per-agent identity + channel secrets (glob; missing dir is not an error).
if [[ -d agents ]]; then
  find agents -type f \
    \( -name 'CLAUDE.md' -o -name 'SOUL.md' -o -name '.mcp.json' \
       -o -name 'access.json' -o -name '.env' \) \
    -print >> "${REPOLIST}"
  # Per-agent memory dir. Depth is pinned so a stray "memory" dir deeper in an
  # agent's tree is not swept in.
  find agents -mindepth 2 -maxdepth 2 -type d -name memory -print >> "${REPOLIST}"
fi

# Auto-memory (Claude Code's <config>/projects/<project>/memory) of the main
# agent, the workers and every sub-agent. On a typical install each of those
# config dirs' `projects` is a SYMLINK to the one shared $HOME/.claude/projects,
# which find would not follow -- so resolve each candidate to its physical path,
# dedupe (ten symlinks to one target are one copy), and file the memory dirs
# under repo/ or home/ depending on where they really live.
REPO_ROOT_P="$(cd "${REPO_ROOT}" && pwd -P)"
HOME_P="$(cd "${HOME}" 2>/dev/null && pwd -P || echo "${HOME}")"
SEEN_PROJECT_DIRS="|"
collect_project_memory() {  # collect_project_memory <projects-dir>
  local pdir="$1" real memdir
  [[ -d "${pdir}" ]] || return 0
  real="$(cd -P "${pdir}" 2>/dev/null && pwd -P)" || return 0
  case "${SEEN_PROJECT_DIRS}" in *"|${real}|"*) return 0 ;; esac
  SEEN_PROJECT_DIRS="${SEEN_PROJECT_DIRS}${real}|"
  for memdir in "${real}"/*/memory; do
    [[ -d "${memdir}" ]] || continue
    case "${memdir}" in
      "${REPO_ROOT_P}"/*) echo "${memdir#"${REPO_ROOT_P}"/}" >> "${REPOLIST}" ;;
      "${HOME_P}"/*)      echo "${memdir#"${HOME_P}"/}" >> "${HOMELIST}" ;;
      *) echo "backup: WARNING -- memory dir outside the repo and \$HOME, not backed up: ${memdir}" >&2 ;;
    esac
  done
}
collect_project_memory .channels-config/projects
for _pd in agents/*/.claude-config/projects; do collect_project_memory "${_pd}"; done
collect_project_memory "${HOME}/.claude/projects"

# home/ group (relative to $HOME)
add_if "${HOMELIST}" "${HOME}" .claude/skills
add_if "${HOMELIST}" "${HOME}" .claude/scheduled-tasks
# MAIN orchestrator channel tokens + pairing state, per provider. bot.pid and
# inbox/ are runtime/transient and intentionally excluded.
if [[ -d "${HOME}/.claude/channels" ]]; then
  ( cd "${HOME}" && find .claude/channels -maxdepth 2 \
      \( -name '.env' -o -name 'access.json' -o -name 'invites.json' \) \
      -print ) >> "${HOMELIST}"
  ( cd "${HOME}" && find .claude/channels -maxdepth 2 -type d -name 'approved' -print ) >> "${HOMELIST}"
fi
# launchd jobs for this fleet. The job labels are com.<MAIN_AGENT_ID>.<service>
# (see src/web/main-agent.ts), so resolve MAIN_AGENT_ID the way the app does
# (src/env.ts: read from .env, default "fleetward" when unset) instead of
# hardcoding one deployment's prefix. Parsing mirrors env.ts: last definition
# wins, surrounding matching quotes stripped.
MAIN_AGENT_ID="fleetward"
if [[ -f "${REPO_ROOT}/.env" ]]; then
  # `|| true`: with `set -o pipefail`, a no-match grep would otherwise fail the
  # whole substitution (and, under `set -e`, abort the backup) on any install
  # that leaves MAIN_AGENT_ID unset and relies on the "fleetward" default.
  _mid="$(grep -E '^[[:space:]]*MAIN_AGENT_ID[[:space:]]*=' "${REPO_ROOT}/.env" | tail -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/' || true)"
  [[ -n "${_mid}" ]] && MAIN_AGENT_ID="${_mid}"
fi
# The installers name the jobs after SERVICE_ID, which may differ from MAIN_AGENT_ID: collect both, so nothing that
# was archived before drops out. A value outside the identifier alphabet is ignored (it would be a find pattern).
SERVICE_ID=""
if [[ -f "${REPO_ROOT}/.env" ]]; then
  SERVICE_ID="$(grep -E '^[[:space:]]*SERVICE_ID[[:space:]]*=' "${REPO_ROOT}/.env" | tail -1 \
    | sed -E 's/^[^=]*=[[:space:]]*//; s/[[:space:]]*$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/' || true)"
fi
[[ "${SERVICE_ID}" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ && "${SERVICE_ID}" != "${MAIN_AGENT_ID}" ]] || SERVICE_ID=""
if [[ -d "${HOME}/Library/LaunchAgents" ]]; then
  ( cd "${HOME}" && find Library/LaunchAgents -maxdepth 1 -name "com.${MAIN_AGENT_ID}.*.plist" -print ) >> "${HOMELIST}"
  if [[ -n "${SERVICE_ID}" ]]; then
    ( cd "${HOME}" && find Library/LaunchAgents -maxdepth 1 -name "com.${SERVICE_ID}.*.plist" -print ) >> "${HOMELIST}"
  fi
fi

# --- Vault master key (goes to a SEPARATE file, never into the archive). ---
# The key value only ever lives in this shell variable and the 0600 output
# file; it is never echoed or passed on a command line.
VAULT_KEY_VALUE=""
VAULT_KEY_SOURCE=""
if [[ -f store/vault.json ]]; then
  # Only macOS ships ${SECURITY_BIN}; elsewhere the -x test simply skips the Keychain.
  if [[ -x "${SECURITY_BIN}" ]] && command -v perl >/dev/null 2>&1; then
    # A locked keychain makes `security` block on a GUI prompt; alarm(5) kills
    # it (same reason keychain.ts has a timeout). perl is always present on macOS.
    # Only a clean exit counts: a non-zero rc (item missing, access denied, alarm
    # kill) discards whatever was printed, so no partial value becomes the sidecar.
    KEYCHAIN_RC=0
    VAULT_KEY_VALUE="$(perl -e 'alarm 5; exec @ARGV' "${SECURITY_BIN}" find-generic-password \
      -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -w 2>/dev/null)" || KEYCHAIN_RC=$?
    if [[ "${KEYCHAIN_RC}" -ne 0 ]]; then
      VAULT_KEY_VALUE=""
    elif [[ -n "${VAULT_KEY_VALUE}" ]]; then
      VAULT_KEY_SOURCE="macOS Keychain"
    fi
  fi
  if [[ -z "${VAULT_KEY_VALUE}" && -s store/.vault-key ]]; then
    VAULT_KEY_VALUE="$(tr -d '[:space:]' < store/.vault-key)"
    [[ -n "${VAULT_KEY_VALUE}" ]] && VAULT_KEY_SOURCE="store/.vault-key"
  fi
  if [[ -z "${VAULT_KEY_VALUE}" && -s store/.vault-key.migrated ]]; then
    VAULT_KEY_VALUE="$(tr -d '[:space:]' < store/.vault-key.migrated)"
    if [[ -n "${VAULT_KEY_VALUE}" ]]; then
      VAULT_KEY_SOURCE="store/.vault-key.migrated (last resort)"
      echo "backup: WARNING -- vault key taken from store/.vault-key.migrated; the Keychain did not answer." >&2
    fi
  fi
  if [[ -z "${VAULT_KEY_VALUE}" ]]; then
    echo "backup: WARNING -- store/vault.json is archived but NO vault master key was found (Keychain locked/empty, no store/.vault-key). The vault in this backup cannot be decrypted." >&2
  fi
fi

# The database restore point is part of every backup on a PostgreSQL install, written beside the archive under the same stamp.
# A missing role or passfile does not stop the archive; it makes this run exit 4 and blocks every pruning in this run.
# A function, so that the nothing-to-archive exit below takes the dump too.
database_step() {
  DUMP_STATUS="none"
  if [[ "${PG_CONFIGURED}" -eq 1 ]]; then
    OLD_UMASK="$(umask)"
    umask 077
    if pg_restore_point_write "${BACKUP_DIR}" "${STAMP}"; then
      DUMP_STATUS="ok"
      echo "backup: wrote ${PG_DUMP_FILE} (${PG_DUMP_SIZE}, sha256 ${PG_DUMP_HASH})"
    else
      DUMP_STATUS="failed"
      echo "backup: ERROR -- NO DATABASE DUMP in this run: ${PG_DUMP_REASON}. The archive was written; this run does not back up the database. Nothing is pruned in this run." >&2
      echo "backup: FIX -- provision the backup role and its passfile (~/.pgpass-fleet-backup, mode 0600), then run backup.sh again. See docs/user-guide/en/22-operations.md, 'Backup and restore on a PostgreSQL install'." >&2
    fi
    umask "${OLD_UMASK}"
  fi
}

# Launch key files (store/runtime-secrets, see src/web/runtime-secret-file.ts) are transient and hold a live provider
# key: they are never archived. Dropped from both lists here, so no later addition can pull them in.
exclude_runtime_secrets() {
  local list="$1" tmp
  tmp="$(mktemp -t fleet-filter.XXXXXX)"
  # Status 1 means no line was left, which is fine; a real grep error must stop the backup, not empty the list.
  grep -v -E '(^|/)runtime-secrets(/|$)' "${list}" > "${tmp}" || [[ $? -eq 1 ]]
  mv "${tmp}" "${list}"
}
exclude_runtime_secrets "${REPOLIST}"
exclude_runtime_secrets "${HOMELIST}"

if [[ ! -s "${REPOLIST}" && ! -s "${HOMELIST}" ]]; then
  echo "backup: nothing to archive" >&2
  database_step
  if [[ "${DUMP_STATUS}" == "failed" ]]; then
    exit 4
  fi
  exit 0
fi

# --- Manifest (stored at the archive root for self-description). -----------
{
  echo "Backup ${STAMP}"
  echo "host: $(hostname 2>/dev/null || echo '?')   user: ${USER:-?}   home: ${HOME}"
  echo "repo root: ${REPO_ROOT}"
  echo "Restore: tar -xpzf <archive> -C <tmp>; copy repo/* -> project root, home/* -> \$HOME."
  echo "See docs/user-guide/en/22-operations.md (Backup and restore) for the runbook. Run the token steps (agent-tokens issue, issue-operator, check) BEFORE the dashboard and the agents start."
  if [[ -n "${VAULT_KEY_SOURCE}" ]]; then
    echo "vault key: separate file $(basename "${VAULT_KEY_OUT}") (NOT in this archive; source: ${VAULT_KEY_SOURCE})"
  elif [[ -f store/vault.json ]]; then
    echo "vault key: NOT AVAILABLE at backup time -- vault.json in this archive cannot be decrypted"
  fi
  echo "--- repo/ ---"; sed 's,^,repo/,' "${REPOLIST}" 2>/dev/null || true
  echo "--- home/ ---"; sed 's,^,home/,' "${HOMELIST}" 2>/dev/null || true
  if [[ "${PG_CONFIGURED}" -eq 1 ]]; then
    # Read by scripts/verify-restore.sh: an archive with this line is checked for everything except the database.
    echo "database: not included (PostgreSQL install)"
  fi
} > "${MANIFEST}"

# --- Assemble the archive via a staging dir, then one plain tar. -----------
# The repo/ and home/ groups are produced by copying into a staging tree, NOT
# by tar name-substitution: bsdtar's `-s` and GNU tar's `--transform` are
# mutually incompatible (on GNU tar, `-s` is `--same-order` and takes no
# argument), so a substitution-based build is not portable. Staging + a single
# `tar -czf -C "${STAGE}" .` works identically on macOS (bsdtar) and Linux
# (GNU tar). Everything backed up is small (a few MB), so the copy is cheap;
# `cp -pR` preserves modes so the 0600 token files stay private.
cp "${MANIFEST}" "${STAGE}/MANIFEST.txt"

stage_group() {  # stage_group <listfile> <base> <group>
  local list="$1" base="$2" group="$3" rel parent
  [[ -s "${list}" ]] || return 0
  while IFS= read -r rel; do
    [[ -z "${rel}" ]] && continue
    parent="$(dirname "${rel}")"
    mkdir -p "${STAGE}/${group}/${parent}"
    cp -pR "${base}/${rel}" "${STAGE}/${group}/${parent}/"
  done < "${list}"
}

stage_group "${REPOLIST}" "${REPO_ROOT}" repo
stage_group "${HOMELIST}" "${HOME}" home

# Archive only the top-level entries that exist (a group dir is absent when
# its list was empty), so tar never errors on a missing entry and the names
# stay clean (no leading "./").
# umask 077 + chmod 600: the archive is never group/world readable, whatever the caller's umask.
( umask 077; cd "${STAGE}" && tar -czf "${ARCHIVE}" MANIFEST.txt \
    $( [[ -d repo ]] && echo repo ) $( [[ -d home ]] && echo home ) )
chmod 600 "${ARCHIVE}"

# Vault key sidecar, written only after the archive succeeded (no orphan key
# file when tar fails). umask 077 so it is never group/world readable.
if [[ -n "${VAULT_KEY_VALUE}" ]]; then
  ( umask 077; printf '%s\n' "${VAULT_KEY_VALUE}" > "${VAULT_KEY_OUT}" )
  chmod 600 "${VAULT_KEY_OUT}"
  echo "backup: wrote ${VAULT_KEY_OUT} (vault master key, separate from the archive)"
  echo "backup: WARNING -- store ${VAULT_KEY_OUT} somewhere OTHER than the archive; archive + key together decrypt the vault." >&2
fi
VAULT_KEY_VALUE=""

ARCHIVE_BYTES="$(wc -c < "${ARCHIVE}" | awk '{print $1}')"
# sha256: shasum on macOS, sha256sum on Linux -- pick whichever is present.
if command -v shasum >/dev/null 2>&1; then
  CHECKSUM="$(shasum -a 256 "${ARCHIVE}" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  CHECKSUM="$(sha256sum "${ARCHIVE}" | awk '{print $1}')"
else
  CHECKSUM="unavailable"
fi
# Write a sidecar .sha256 file next to the archive for offline verification.
( umask 077; echo "${CHECKSUM}  $(basename "${ARCHIVE}")" > "${ARCHIVE%.tar.gz}.sha256" )
echo "backup: wrote ${ARCHIVE} (${ARCHIVE_BYTES} bytes)"
echo "backup: sha256 ${CHECKSUM}"
if [[ "${PG_CONFIGURED}" -eq 1 ]]; then
  # The archive still does not hold the database (its MANIFEST says so); the dump is the separate file beside it.
  echo "backup: NOTICE -- this install is configured for PostgreSQL. The database is NOT in this archive; its dump is the separate file fleet-<stamp>.dump beside it. Copy both off the machine (operator's duty)." >&2
fi
database_step

# The archive contains sensitive tokens (dashboard bearer, channel bot tokens,
# project .env secrets). Do not auto-sync ${BACKUP_DIR} to iCloud, Dropbox,
# Google Drive, or any other cloud-backup folder. Keep it local.
echo "backup: WARNING -- archive contains sensitive tokens; keep ${BACKUP_DIR} out of cloud-sync folders (iCloud / Dropbox / Google Drive)." >&2

# Keep the newest ${KEEP} archives, drop the rest. while-read (not mapfile)
# for macOS bash 3.2 compatibility. Remove the .sha256 sidecar alongside.
#
# Retention guard. State of one run: A = applied count (.applied-keep, empty when none), P = pending "count unixtime"
# (.pending-keep), K = BACKUP_KEEP, T = archives that would be pruned (archives - K, when positive). The rows are checked top
# to bottom; the first that matches decides:
#
#   | T   | condition                                  | action this run                              | writes                         |
#   |-----|--------------------------------------------|----------------------------------------------|--------------------------------|
#   | 0   | (none)                                     | nothing to prune                             | A = K if A empty or K >= A; P removed |
#   | >=1 | K >= A (A set)                             | prune now (unchanged or raised count)        | A = K; P removed               |
#   | >=1 | P = K and P is at least 6 h old            | prune now (the held count has waited)        | A = K; P removed               |
#   | >=1 | otherwise (no record, or lower K not yet waited) | HELD: notify, nothing pruned           | P = K now, unless P already = K |
#   | >=1 | HELD, but the notice cannot be delivered   | exit 3, every archive kept                   | nothing                        |
#
# So a new or lower count is announced once, then prunes on the next run at least 6 h later, and from then on it is the applied
# count: later runs prune daily without a notice. A lower count that deletes nothing (T = 0) is not recorded, so its first real
# deletion is held. The daily rotation (K = A, one new archive, one old one out) is the second row.
# The database dumps this script wrote: exactly fleet-<YYYYMMDD>-<HHMMSS>.dump, newest first (the fixed-width stamp sorts
# by name). A dump placed by hand (fleet-before-migration.dump) never matches: it is neither counted nor pruned. Always
# succeeds, also when there is no dump at all (set -o pipefail must not abort a run that has none).
list_own_dumps() {
  local f base
  for f in "${BACKUP_DIR}"/fleet-*.dump; do
    [[ -f "${f}" ]] || continue
    base="${f##*/}"
    if [[ "${base}" =~ ^fleet-[0-9]{8}-[0-9]{6}\.dump$ ]]; then
      printf '%s\n' "${f}"
    fi
  done | sort -r
}
# Every archive in BACKUP_DIR, newest first: the current name and the one older builds wrote. They share one count and one
# prune; the name alone does not decide the age (ls -t sorts both patterns together by modification time).
list_archives() {
  ls -1t "${BACKUP_DIR}"/fleet-archive-*.tar.gz "${BACKUP_DIR}"/claudeclaw-*.tar.gz 2>/dev/null || true
}
APPLIED_FILE="${BACKUP_DIR}/.applied-keep"
PENDING_FILE="${BACKUP_DIR}/.pending-keep"
PENDING_MIN_AGE_S=21600
# BACKUP_NOTIFY_CMD: test hook (a stub that gets the message as its argument and returns its status); empty = the main
# agent through agent-api.sh. Returns 0 when the notice went out.
notify_main() {
  if [[ -n "${BACKUP_NOTIFY_CMD:-}" ]]; then
    "${BACKUP_NOTIFY_CMD}" "$1"
    return $?
  fi
  bash "${REPO_ROOT}/scripts/agent-api.sh" --agent "${MAIN_AGENT_ID}" POST /api/messages \
    "{\"from\":\"${MAIN_AGENT_ID}\",\"to\":\"${MAIN_AGENT_ID}\",\"content\":\"$1\"}" >/dev/null 2>&1
}
if [[ "${DUMP_STATUS}" == "failed" ]]; then
  echo "backup: NOTICE -- retention skipped in this run: the database dump failed, so no archive or dump is pruned" >&2
fi
if [[ -n "${KEEP}" ]] && [[ "${DUMP_STATUS}" != "failed" ]]; then
  TO_PRUNE="$(list_archives | tail -n +$((KEEP + 1)) | wc -l | tr -d ' ' || true)"
  # The hold decision counts the dumps as well: a lowered count that would prune dumps is held and announced like archives.
  DUMPS_TO_PRUNE="$(list_own_dumps | tail -n +$((KEEP + 1)) | wc -l | tr -d ' ' || true)"
  TO_PRUNE=$(( ${TO_PRUNE:-0} > ${DUMPS_TO_PRUNE:-0} ? ${TO_PRUNE:-0} : ${DUMPS_TO_PRUNE:-0} ))
  # A record is valid only when the whole file is one count (pending: a count and a Unix time). Anything else is no record.
  APPLIED=""
  APPLIED_RAW="$(cat "${APPLIED_FILE}" 2>/dev/null || true)"
  if [[ "${APPLIED_RAW}" =~ ^[1-9][0-9]{0,8}$ ]]; then APPLIED="${APPLIED_RAW}"; fi
  PENDING=""
  PENDING_AT=0
  PENDING_RAW="$(cat "${PENDING_FILE}" 2>/dev/null || true)"
  if [[ "${PENDING_RAW}" =~ ^([1-9][0-9]{0,8})[[:space:]]+([0-9]{1,12})$ ]]; then
    PENDING="${BASH_REMATCH[1]}"
    PENDING_AT="${BASH_REMATCH[2]}"
  fi
  NOW="$(date +%s)"
  HOLD=0
  if [[ "${TO_PRUNE:-0}" -ge 1 ]]; then
    if [[ -n "${APPLIED}" ]] && [[ "${KEEP}" -ge "${APPLIED}" ]]; then
      HOLD=0   # not lower than the count already applied
    elif [[ -n "${PENDING}" ]] && [[ "${PENDING}" == "${KEEP}" ]] && (( NOW - PENDING_AT >= PENDING_MIN_AGE_S )); then
      HOLD=0   # held before with this same count, and it has waited long enough
    else
      HOLD=1
    fi
  fi
  if [[ "${HOLD}" -eq 1 ]]; then
    echo "backup: NOTICE -- ${TO_PRUNE} archives would be pruned (BACKUP_KEEP=${KEEP}, last applied=${APPLIED:-none}); nothing is pruned in this run; the same count prunes on a later run after ${PENDING_MIN_AGE_S} seconds" >&2
    if ! notify_main "[backup] ${TO_PRUNE} archives would be pruned (BACKUP_KEEP=${KEEP}, last applied=${APPLIED:-none}). Nothing was pruned in this run. The same count prunes on a later run, once it has waited 6 hours, unless BACKUP_KEEP changes again."; then
      echo "backup: the archive was created, but the retention is held and the main agent could not be notified (ERROR): every archive is kept and the count is not recorded as pending" >&2
      exit 3
    fi
    if [[ "${PENDING}" != "${KEEP}" ]]; then
      ( umask 077; echo "${KEEP} ${NOW}" > "${PENDING_FILE}" ) || echo "backup: WARNING -- could not record the pending count in ${PENDING_FILE}" >&2
    fi
  else
    list_archives | tail -n +$((KEEP + 1)) | while IFS= read -r f; do
      [[ -z "${f}" ]] && continue
      rm -f "${f}" "${f%.tar.gz}.sha256" "${f%.tar.gz}.vault-key"
      echo "backup: pruned $(basename "${f}")"
    done
    # Database dumps follow the same count and the same rule: pruned only in a run that prunes the archives.
    list_own_dumps | tail -n +$((KEEP + 1)) | while IFS= read -r f; do
      [[ -z "${f}" ]] && continue
      rm -f "${f}" "${f}.sha256"
      echo "backup: pruned $(basename "${f}")"
    done
    rm -f "${PENDING_FILE}"
    # A run that deleted is recorded, also a lower count (it was announced and confirmed; keeping the higher applied count would
    # hold every later deletion again). A lower count that deletes nothing is not recorded: the applied count stays the higher
    # one, so its first deletion is held.
    if [[ "${TO_PRUNE:-0}" -ge 1 ]] || [[ -z "${APPLIED}" ]] || [[ "${KEEP}" -ge "${APPLIED}" ]]; then
      ( umask 077; echo "${KEEP}" > "${APPLIED_FILE}" ) || echo "backup: WARNING -- could not record the applied retention count in ${APPLIED_FILE}" >&2
    fi
  fi
fi

# A failed database dump is a failed backup: non-zero exit, after the archive and with nothing pruned.
if [[ "${DUMP_STATUS}" == "failed" ]]; then
  exit 4
fi
