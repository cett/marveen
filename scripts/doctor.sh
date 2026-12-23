#!/bin/bash
# Marveen system health check. Run: bash scripts/doctor.sh
# Exit 0 = all OK, 1 = something failed

set -u
INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$INSTALL_DIR"

# portable_mtime / portable_age (GNU and BSD stat). A checkout without the file reads as "cannot read", not a crash.
. "$INSTALL_DIR/scripts/lib/portable.sh" 2>/dev/null || true

GREEN='\033[0;32m'; YELLOW='\033[0;33m'; RED='\033[0;31m'; BOLD='\033[1m'; RESET='\033[0m'
ok()   { echo -e "  ${GREEN}✓${RESET} $1"; }
warn() { echo -e "  ${YELLOW}⚠${RESET} $1"; }
fail() { echo -e "  ${RED}✗${RESET} $1"; FAIL=1; }

FAIL=0
MAIN_AGENT_ID="$(grep -E '^MAIN_AGENT_ID=' .env 2>/dev/null | head -1 | cut -d= -f2-)"
# Dashboard port: env WEB_PORT, else .env, else the 3420 default. A fixed 3420
# made this diagnostic report a RUNNING dashboard as dead on any other port --
# and it is run precisely when something is already wrong.
WEB_PORT="${WEB_PORT:-$(grep -E '^WEB_PORT=' "$(dirname "$0")/../.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d ' "')}"
WEB_PORT="${WEB_PORT:-3420}"
MAIN_AGENT_ID="${MAIN_AGENT_ID:-marveen}"

# Authenticated GET against the dashboard; prints nothing and fails when the
# token is missing or the dashboard does not answer. The doctor reads database
# facts through the API instead of opening the database file.
api_get() {
  local out
  out="$(DASHBOARD_BASE_URL="http://localhost:${WEB_PORT}" bash scripts/agent-api.sh --token operator --max-time 5 GET "$1" 2>/dev/null)" || return 1
  printf '%s\n' "$out"
}

echo -e "\n${BOLD}Marveen Doctor${RESET}: $(date '+%Y-%m-%d %H:%M:%S')\n"

# --- Services (systemd on Linux, launchd on macOS) ---
echo -e "${BOLD}Services${RESET}"
for component in channels dashboard; do
  if [ "$(uname -s)" = "Darwin" ]; then
    # launchd label convention: com.<MAIN_AGENT_ID>.<component>
    label="com.${MAIN_AGENT_ID}.${component}"
    # `launchctl list` prints "PID Status Label"; a literal "-" PID means loaded
    # but not currently running.
    pid="$(launchctl list 2>/dev/null | awk -v l="$label" '$3 == l {print $1}')"
    if [ -n "$pid" ] && [ "$pid" != "-" ]; then
      ok "$label: running (pid $pid)"
    elif [ -n "$pid" ]; then
      fail "$label: loaded but NOT running"
    else
      fail "$label: not loaded"
    fi
  else
    svc="${MAIN_AGENT_ID}-${component}"
    if systemctl --user is-active "$svc.service" &>/dev/null; then
      ok "$svc: running"
    else
      fail "$svc: NOT running"
    fi
  fi
done

# --- Tmux sessions ---
echo -e "\n${BOLD}Tmux sessions${RESET}"
if tmux has-session -t "${MAIN_AGENT_ID}-channels" 2>/dev/null; then
  ok "${MAIN_AGENT_ID}-channels: alive"
else
  warn "${MAIN_AGENT_ID}-channels: not running"
fi

# The heartbeat SUB-AGENT (session agent-heartbeat) is opt-in and OFF by default
# -- see the HEARTBEAT_AGENT_ENABLED gate in src/index.ts. Warning about a
# missing session on an install that never asked for it is pure noise, so only
# complain when it is actually switched on. The flag can come from the
# stored system config (config-overrides.json was migrated and retired, S8B)
# or from .env -- GET /api/settings already returns the effective value with
# config.ts's db-over-env precedence; .env is the fallback when the dashboard
# does not answer.
HB_AGENT=$(api_get /api/settings | python3 -c "
import sys, json
v = next((s['value'] for s in json.load(sys.stdin)['settings'] if s['key'] == 'HEARTBEAT_AGENT_ENABLED'), None)
print('' if v is None else ('1' if v in (True, 1, '1', 'true') else '0'))
" 2>/dev/null)
if [ -z "$HB_AGENT" ]; then
  HB_AGENT=$(grep -E "^HEARTBEAT_AGENT_ENABLED=" .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d ' "')
fi
if [ "$HB_AGENT" = "1" ]; then
  if tmux has-session -t "agent-heartbeat" 2>/dev/null; then
    ok "agent-heartbeat: alive"
  else
    warn "agent-heartbeat: enabled but NOT running"
  fi
else
  ok "agent-heartbeat: off by design (HEARTBEAT_AGENT_ENABLED not set)"
fi

# --- Channel health ---
echo -e "\n${BOLD}Telegram bridge${RESET}"
bash scripts/verify-channels-health.sh 2>&1 | grep -E '^\s+\(|HEALTHY|UNHEALTHY' | while read line; do
  case "$line" in
    *OK*) echo -e "  ${GREEN}✓${RESET} $line" ;;
    *FAIL*) echo -e "  ${RED}✗${RESET} $line"; FAIL=1 ;;
    *) echo "  $line" ;;
  esac
done
# Re-check exit code separately since subshell can't set FAIL
if ! bash scripts/verify-channels-health.sh &>/dev/null; then
  FAIL=1
fi

# --- Managed-settings channel org-policy gate ---
# claude-code >= 2.1.205 silently drops channel-plugin INBOUND notifications on a
# team/enterprise org unless the system managed-settings has channelsEnabled:true.
# Diagnostic only (warn, not fail): a personal org ignores the flag.
echo -e "\n${BOLD}Managed-settings${RESET}"
case "$(uname -s)" in
  Darwin) MANAGED_FILE="/Library/Application Support/ClaudeCode/managed-settings.json" ;;
  Linux)  MANAGED_FILE="/etc/claude-code/managed-settings.json" ;;
  *)      MANAGED_FILE="" ;;
esac
if [ -z "$MANAGED_FILE" ]; then
  warn "channelsEnabled: nem tamogatott OS -- kihagyva"
elif [ -f "$MANAGED_FILE" ] && python3 -c "import json,sys; sys.exit(0 if json.load(open('$MANAGED_FILE')).get('channelsEnabled') is True else 1)" 2>/dev/null; then
  ok "channelsEnabled: OK ($MANAGED_FILE)"
else
  warn "channelsEnabled: HIANYZIK -- team/enterprise orgnal a bejovo channel-uzenetek eldobodhatnak. Fix: bash scripts/ensure-managed-channels-enabled.sh"
fi

# --- Channel keepalive ---
echo -e "\n${BOLD}Keepalive${RESET}"
KA_FILE="store/.channel-keepalive"
if [ -f "$KA_FILE" ]; then
  # portable_age: GNU and BSD stat, and a future mtime (clock set back) is "unknown", not a negative age
  KA_RC=0
  KA_AGE="$(portable_age "$KA_FILE")" || KA_RC=$?
  if [ "$KA_RC" -eq 2 ]; then
    warn "channel-keepalive: the file's mtime is in the future (clock set back?) -- the watchdog cannot judge its age until the clock catches up"
  elif [ "$KA_RC" -ne 0 ]; then
    warn "channel-keepalive: the file's mtime cannot be read"
  elif [ "$KA_AGE" -lt 600 ]; then
    ok "channel-keepalive: refreshed ${KA_AGE}s ago"
  elif [ "$KA_AGE" -lt 1200 ]; then
    warn "channel-keepalive: ${KA_AGE}s ago (watch out, restart after 18 min)"
  else
    fail "channel-keepalive: STALE (${KA_AGE}s) -- dashboard will likely restart"
  fi
else
  fail "channel-keepalive: file missing"
fi

# The keepalive probe stamps store/.channel-keepalive-probe at the start of every run (180s). Without a fresh stamp
# the probe is not running (on macOS: the launchd agent starts only while the user is logged in at the console), the
# keepalive file ages on a quiet session, and channel-watchdog.sh ignores its age after 600s.
PROBE_STAMP="store/.channel-keepalive-probe"
if [ -f "$PROBE_STAMP" ]; then
  PROBE_RC=0
  PROBE_AGE="$(portable_age "$PROBE_STAMP")" || PROBE_RC=$?
  if [ "$PROBE_RC" -eq 2 ]; then
    warn "channel-keepalive-probe: the stamp's mtime is in the future (clock set back?) -- the watchdog treats the probe as not running until the clock catches up"
  elif [ "$PROBE_RC" -ne 0 ]; then
    warn "channel-keepalive-probe: the stamp's mtime cannot be read"
  elif [ "$PROBE_AGE" -lt 600 ]; then
    ok "channel-keepalive-probe: ran ${PROBE_AGE}s ago"
  else
    warn "channel-keepalive-probe: NOT RUNNING (last run ${PROBE_AGE}s ago) -- the watchdog ignores the keepalive age meanwhile. Fix: bash scripts/install-channel-keepalive-probe.sh --load (macOS: a console login is needed, then launchctl bootstrap gui/\$(id -u) <plist>)"
  fi
else
  warn "channel-keepalive-probe: NOT RUNNING (no store/.channel-keepalive-probe) -- the watchdog ignores the keepalive age meanwhile. Fix: bash scripts/install-channel-keepalive-probe.sh --load (macOS: a console login is needed)"
fi

# --- Prod-tree guard hook (drift against the installer) ---
# The post-checkout hook on the main checkout is generated by scripts/install-prod-tree-guard-hook.sh. An older
# installed copy (the first version called curl with the dashboard token file and a fixed sender) keeps working
# silently until it is replaced, so compare the installed file with the heredoc the installer would write now.
echo -e "\n${BOLD}Prod-tree guard${RESET}"
PTG_INSTALLER="scripts/install-prod-tree-guard-hook.sh"
PTG_COMMON="$(git rev-parse --git-common-dir 2>/dev/null)"
if [ ! -f "$PTG_INSTALLER" ] || [ -z "$PTG_COMMON" ]; then
  warn "prod-tree guard: no installer or not a git checkout -- skipped"
else
  PTG_HOOK="$PTG_COMMON/hooks/post-checkout"
  PTG_WANT="$(awk '/^cat > "\$HOOK_DIR\/post-checkout" <<.EOF.$/{f=1; next} f && /^EOF$/{exit} f' "$PTG_INSTALLER")"
  if [ ! -f "$PTG_HOOK" ]; then
    warn "prod-tree guard: post-checkout hook NOT installed. Fix: bash scripts/install-prod-tree-guard-hook.sh"
  elif [ -z "$PTG_WANT" ]; then
    warn "prod-tree guard: cannot read the expected hook out of $PTG_INSTALLER -- drift not checked"
  elif [ "$(cat "$PTG_HOOK")" = "$PTG_WANT" ]; then
    ok "prod-tree guard: post-checkout hook matches the installer"
  elif grep -q 'dashboard-token' "$PTG_HOOK" 2>/dev/null; then
    warn "prod-tree guard: the installed post-checkout is the OLD version (curl + store/.dashboard-token, fixed sender). Fix: bash scripts/install-prod-tree-guard-hook.sh"
  else
    warn "prod-tree guard: the installed post-checkout differs from the installer (drift). Fix: bash scripts/install-prod-tree-guard-hook.sh"
  fi
fi

# --- Settings ---
echo -e "\n${BOLD}Configuration${RESET}"
if [ -f ".claude/settings.json" ]; then
  MODEL=$(python3 -c "import json; d=json.load(open('.claude/settings.json')); print(d.get('model','NONE'))" 2>/dev/null)
  ok "Model: $MODEL"
  HOOK_COUNT=$(python3 -c "import json; d=json.load(open('.claude/settings.json')); print(len(d.get('hooks',{})))" 2>/dev/null)
  ok "Hooks: $HOOK_COUNT configured"
else
  fail ".claude/settings.json missing"
fi

# --- Gate hooks: onFailure ---
# A PreToolUse gate entry without onFailure "block" is waved through when the hook times out or fails to start
# (the host counts that as a non-blocking error). scripts/gate-onfailure-check.py reads the tracked project
# settings, every sub-agent's settings and ~/.claude/settings.json, and the installed claude version (the key
# needs 2.1.314 or later). It also reads the settings file of every background worker home (the slow and the fast
# worker of the main agent, MARVEEN_WORKER_DIR / MARVEEN_WORKER_DIR_FAST, and every ~/.*-worker* folder with a
# .claude-config): one line per worker home, FAIL when a gate entry is missing or lacks onFailure "block" (a worker
# runs with bypass permissions, so without the entries it runs ungated). A worker is fixed by a dashboard restart
# (ensureWorkerCwd writes the entries) and a respawn of the worker. Read-only; a FAIL line is a doctor failure.
echo -e "\n${BOLD}Gate hooks (onFailure)${RESET}"
if [ -f scripts/gate-onfailure-check.py ]; then
  GATE_OF_OUT=$(python3 scripts/gate-onfailure-check.py 2>&1 || true)
  while IFS= read -r gate_of_line; do
    case "$gate_of_line" in
      OK\ *)   ok   "$(echo "${gate_of_line#OK}" | sed 's/^ *//')" ;;
      INFO\ *) ok   "$(echo "${gate_of_line#INFO}" | sed 's/^ *//')" ;;
      WARN\ *) warn "$(echo "${gate_of_line#WARN}" | sed 's/^ *//')" ;;
      FAIL\ *) fail "$(echo "${gate_of_line#FAIL}" | sed 's/^ *//')" ;;
    esac
  done <<< "$GATE_OF_OUT"
else
  fail "scripts/gate-onfailure-check.py missing"
fi

# --- Skill lint (WARN only) ---
# scripts/skill-lint.py, read-only: a linked or scripts/, references/, assets/ file that a SKILL.md names and that
# does not exist, a name that is not the folder name, a placeholder left in the name. A warning, never a failure.
echo -e "\n${BOLD}Skill lint${RESET}"
if [ -f scripts/skill-lint.py ]; then
  SKILL_LINT_RC=0
  SKILL_LINT_OUT=$(python3 scripts/skill-lint.py 2>/dev/null) || SKILL_LINT_RC=$?
  SKILL_LINT_LAST=$(printf '%s\n' "$SKILL_LINT_OUT" | tail -n 1)
  case "$SKILL_LINT_RC" in
    0)  ok "$SKILL_LINT_LAST" ;;
    42) warn "$SKILL_LINT_LAST; full list: python3 scripts/skill-lint.py" ;;
    *)  warn "skill-lint: could not read the skill DB (exit $SKILL_LINT_RC); full output: python3 scripts/skill-lint.py" ;;
  esac
else
  warn "scripts/skill-lint.py missing"
fi

# --- .env keys ---
echo -e "\n${BOLD}.env keys${RESET}"
for key in MAIN_AGENT_ID BOT_NAME TELEGRAM_BOT_TOKEN ALLOWED_CHAT_ID; do
  val=$(grep -E "^${key}=" .env 2>/dev/null | head -1 | cut -d= -f2-)
  if [ -n "$val" ]; then ok "$key: present"; else fail "$key: MISSING"; fi
done
# The password wall (docs/pg-provisioning.md, "Passwords"): a pg_hba rule still at trust or peer lets a local program in
# without a password. The target is the host and port of MARVEEN_PG_URL (never its user or password), not the libpq
# Facts read; anything not clean is a WARN that names the target:
#   1. passwordless probes, one per path (the URL host; for a loopback host also the default socket, 127.0.0.1 and ::1)
#      and per role and database (the URL's role, the marveen owner and backup roles, a drill role and the OS superuser,
#      and a replication connection as the OS superuser). A connection that gets in, or gets past authentication without a
#      password, is a WARN. Refusals on every probe are the OK. No server on the URL's own host is a WARN (not tested).
#   2. pg_hba_file_rules, only when readable (it needs superuser): trust or peer rules, a rule with an error or no auth
#      method, or an empty view are WARNs. Unreadable is not a WARN: the OK says the rules were not inspected.
#   3. the file is not newer than the last reload (pg_stat_file against pg_conf_load_time()), only when the view is readable.
# Only the shape of a rule is printed: no connection string, no password.
# psql for the wall check (wall_psql): no password from the environment or a password file (PGPASSFILE names a path that
# does not exist), no PGHOST, PGHOSTADDR, PGUSER, PGDATABASE or PGPORT override, C locale so a refusal is recognised by its
# English text. A libpq warning on stderr is never a refusal: the refusal patterns are the server's own messages.
wall_psql() {
  env -u PGPASSWORD -u PGHOST -u PGHOSTADDR -u PGSERVICE -u PGUSER -u PGDATABASE -u PGPORT PGPASSFILE=/nonexistent/marveen-doctor-no-pgpass \
    PGCONNECT_TIMEOUT=5 LC_ALL=C psql -X -w "$@"
}

# One probe's psql outcome: refused (the wanted answer), through (the connection got in without a password, or got past
# authentication and failed afterwards: role or database missing, not allowed to log in, peer mismatch), noserver (nothing
# listens there), untested (anything else).
wall_class() {
  local rc="$1" out="$2"
  if [ "$rc" -eq 0 ]; then echo through; return; fi
  case "$out" in
    *"no password supplied"*|*"password authentication failed"*|*"no pg_hba.conf entry"*) echo refused ;;
    *"does not exist"*|*"is not permitted to log in"*|*"permission denied for database"*|*"must be superuser or replication role"*|*"Peer authentication failed"*) echo through ;;
    *"Connection refused"*|*"No such file or directory"*|*"timeout expired"*|*"could not translate host name"*) echo noserver ;;
    *) echo untested ;;
  esac
}

pg_hba_wall_check() {
  if ! command -v psql >/dev/null 2>&1; then
    warn "psql not found: the pg_hba check did not run"
    return
  fi
  local bad="MARVEEN_PG_URL could not be parsed: the pg_hba check did not run"
  local lines url rest pre userinfo hostpart user_raw host port delim mlen db_raw plain label app expect dbname urole osuser
  local rows rc weak broken count bcount list newer newer_rc problems pg_re auth_re i pname pr p role rest2 db kind cls out out_rc
  local refused_n refused_paths nosrv_paths note hflag what
  local -a tl th probes
  # The app reads the secret mount first, then the environment, then the .env file (src/db/pg/url.ts). This check reads the
  # .env line only, so when another source could win it does not vouch for a URL it did not read.
  if [ -e /run/secrets/MARVEEN_PG_URL ]; then
    warn "MARVEEN_PG_URL comes from the secret mount: the pg_hba check did not read it"
    return
  fi
  if [ -n "${MARVEEN_PG_URL:-}" ]; then
    warn "MARVEEN_PG_URL is set in the environment, which the app reads before .env: the pg_hba check did not run"
    return
  fi
  lines=$(grep -c -E '^MARVEEN_PG_URL=' .env 2>/dev/null || true)
  if [ "${lines:-0}" -eq 0 ]; then return; fi
  if [ "$lines" -gt 1 ]; then
    warn "MARVEEN_PG_URL is in .env more than once: the pg_hba check did not run"
    return
  fi
  url=$(grep -E '^MARVEEN_PG_URL=' .env 2>/dev/null | head -1 | cut -d= -f2-)
  # Quotes around the value are dropped, as the app drops them (src/env.ts).
  if [[ $url == \"*\" || $url == \'*\' ]]; then url=${url:1:${#url}-2}; fi
  # The URL is read the way libpq reads a URI: the userinfo ends at the first '@' that comes before the first '/'. A '@'
  # left in the host part, or a host, port, user or database that is not plain, fails closed. Nothing of the value is
  # printed: only host, port, role and database names are, and only from the shape checked here.
  # A query parameter that names a connection setting overrides the URL in libpq, and may in the app's parser: the check does
  # not read such a URL and says so. The parameter's value is not printed.
  q=$(printf '%s' "${url#*\?}" | tr 'A-Z' 'a-z')
  if [[ $url == *\?* ]] && [[ $q =~ (^|\&)(host|hostaddr|port|user|dbname|database|password|service)= ]]; then
    warn "MARVEEN_PG_URL sets a connection setting in its query string: the pg_hba check did not run (keep the settings in the URL's own parts)"
    return
  fi
  pg_re='^postgres(ql)?://(.*)$'
  if ! [[ $url =~ $pg_re ]]; then warn "$bad"; return; fi
  rest=${BASH_REMATCH[2]}
  pre=${rest%%/*}
  if [[ $pre == *@* ]]; then userinfo=${rest%%@*}; hostpart=${rest#*@}; else userinfo=""; hostpart=$rest; fi
  user_raw=${userinfo%%:*}
  auth_re='^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:([0-9]+))?([/?]|$)'
  if [[ $hostpart == *@* ]] || ! [[ $hostpart =~ $auth_re ]]; then warn "$bad"; return; fi
  host=${BASH_REMATCH[1]}; port=${BASH_REMATCH[3]:-5432}; delim=${BASH_REMATCH[4]}; mlen=${#BASH_REMATCH[0]}
  db_raw=""
  if [ "$delim" = "/" ]; then db_raw=${hostpart:$mlen}; db_raw=${db_raw%%\?*}; fi
  if ! [[ $port =~ ^[1-9][0-9]{0,4}$ ]] || [ "$port" -gt 65535 ]; then warn "$bad"; return; fi
  if ! [[ $user_raw =~ ^[A-Za-z0-9_.-]*$ ]] || ! [[ $db_raw =~ ^[A-Za-z0-9_.-]*$ ]]; then warn "$bad"; return; fi
  # The app's parser (pg-connection-string) reads a raw '#' or '?' in the userinfo as another host: refuse rather than check
  # the wrong host. A '@' with an empty user is refused too: the text before it would be a password.
  if [[ $userinfo == *[#?]* ]]; then
    warn "MARVEEN_PG_URL has a raw '#' or '?' in its password: the app reads another host, so the pg_hba check did not run (percent-encode it)"
    return
  fi
  if [[ $pre == *@* ]] && [ -z "$user_raw" ]; then warn "$bad"; return; fi
  plain=${host#[}; plain=${plain%]}
  # The app's own parser (pg-connection-string, the one pg.Client uses) must read the same host, port, role and database.
  # The URL goes in on stdin; only the four parsed fields come back, and a parse error prints nothing.
  if ! command -v node >/dev/null 2>&1 || [ ! -f node_modules/pg-connection-string/package.json ]; then
    warn "MARVEEN_PG_URL could not be cross-checked with the app's parser (node or node_modules is missing): the pg_hba check did not run"
    return
  fi
  app=$(printf '%s' "$url" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const c=require(process.cwd()+"/node_modules/pg-connection-string").parse(s);process.stdout.write(JSON.stringify([c.host||"",String(c.port||5432),c.user||"",c.database||c.user||"",c.hostaddr||""]))}catch(e){process.exit(3)}})' 2>/dev/null)
  app_rc=$?
  # 3 is a parse error (the URL is not read); any other failure means node itself did not run.
  if [ "$app_rc" -ne 0 ] && [ "$app_rc" -ne 3 ]; then
    warn "MARVEEN_PG_URL could not be cross-checked with the app's parser (node did not run, exit $app_rc): the pg_hba check did not run"
    return
  fi
  # hostaddr is not read by the check: any value the app would use instead of the host is a mismatch
  expect=$(printf '["%s","%s","%s","%s",""]' "$plain" "$port" "$user_raw" "${db_raw:-$user_raw}")
  if [ "$app" != "$expect" ]; then
    warn "MARVEEN_PG_URL is read differently by the doctor and by the app: the pg_hba check did not run (percent-encode special characters in the password)"
    return
  fi

  osuser=$(id -un 2>/dev/null || echo unknown)
  dbname=${db_raw:-$user_raw}
  urole=${user_raw:-$osuser}
  case "$plain" in
    *:*) label="[$plain]:$port" ;;
    *) label="$plain:$port" ;;
  esac
  # Paths: the URL host first. For a loopback host also the default socket (no -h), 127.0.0.1 and ::1.
  tl=("$label"); th=("$plain")
  case "$plain" in
    127.0.0.1|localhost|::1)
      tl+=("local socket:$port"); th+=("")
      if [ "$plain" != "127.0.0.1" ]; then tl+=("127.0.0.1:$port"); th+=("127.0.0.1"); fi
      if [ "$plain" != "::1" ]; then tl+=("[::1]:$port"); th+=("::1"); fi
      ;;
  esac
  # Identities: the URL's role, the marveen owner, backup and drill roles, all on the URL's database, and the OS superuser on postgres,
  # and the OS superuser on a replication connection. Every probe names its role and database (-U, -d), so the shell's
  # environment cannot change what is tested.
  probes=("$urole|$dbname|q" "marveen_owner|$dbname|q" "marveen_backup|$dbname|q" "marveen_drill|$dbname|q" "$osuser|postgres|q" "$osuser||r")

  refused_n=0; refused_paths=""; nosrv_paths=""
  for i in "${!tl[@]}"; do
    pname=${tl[$i]}; pr=0
    hflag=""
    if [ -n "${th[$i]}" ]; then hflag="-h ${th[$i]}"; fi
    for p in "${probes[@]}"; do
      role=${p%%|*}; rest2=${p#*|}; db=${rest2%%|*}; kind=${rest2#*|}
      if [ "$kind" = r ]; then
        out=$(wall_psql $hflag -p "$port" -U "$role" -d "replication=true" -c 'IDENTIFY_SYSTEM' 2>&1); out_rc=$?
        what="replication connection as role $role"
      else
        out=$(wall_psql $hflag -p "$port" -U "$role" -d "$db" -c 'SELECT 1' 2>&1); out_rc=$?
        what="role $role to database $db"
      fi
      cls=$(wall_class "$out_rc" "$out")
      case "$cls" in
        refused) refused_n=$((refused_n + 1)); pr=$((pr + 1)) ;;
        through)
          warn "$pname: a connection without a password succeeds ($what): the password wall is not in force (docs/pg-provisioning.md, Passwords)"
          return ;;
        noserver)
          if [ "$i" -eq 0 ]; then warn "$label: no server answered: the wall was not tested"; return; fi
          nosrv_paths="${nosrv_paths:+$nosrv_paths, }$pname"
          break ;;
        *)
          warn "$pname: no passwordless refusal could be observed ($what, psql exit $out_rc): the wall was not tested"
          return ;;
      esac
    done
    if [ "$pr" -gt 0 ]; then refused_paths="${refused_paths:+$refused_paths, }$pname"; fi
  done
  if [ "$refused_n" -eq 0 ]; then
    warn "$label: no passwordless refusal could be observed: the wall was not tested"
    return
  fi
  note=""
  if [ -n "$nosrv_paths" ]; then note="; not reachable: $nosrv_paths"; fi

  # The rule view needs superuser: behind the wall it is refused too, and the rules are not inspected. That is an OK that
  # claims only the refusals above.
  rows=$(wall_psql -h "$plain" -p "$port" -U "$urole" -d "$dbname" -A -t -F '|' -c \
    "SELECT type, array_to_string(database, ','), coalesce(address, '-'), coalesce(auth_method, '-'), coalesce(error, '') FROM pg_hba_file_rules" 2>/dev/null)
  rc=$?
  if [ "$rc" -ne 0 ]; then
    ok "$label: passwordless connection refused on $refused_paths ($refused_n probes, only the roles and databases listed were tested); pg_hba rules not inspected (reading them needs superuser or pg_read_all_settings)$note"
    return
  fi
  if [ -z "$rows" ]; then
    warn "$label: pg_hba_file_rules returned no rule: the trust/peer check did not run"
    return
  fi
  problems=0
  weak=$(printf '%s\n' "$rows" | awk -F'|' 'NF && ($4 == "trust" || $4 == "peer") { print $1 " " $2 " " $3 " " $4 }')
  count=$(printf '%s\n' "$weak" | grep -c . || true)
  if [ "$count" -gt 0 ]; then
    list=$(printf '%s\n' "$weak" | paste -sd ';' - | sed 's/;/; /g')
    warn "$label: pg_hba.conf has $count rule(s) still at trust or peer ($list): a local program connects without a password (docs/pg-provisioning.md, Passwords)"
    problems=1
  fi
  broken=$(printf '%s\n' "$rows" | awk -F'|' 'NF && ($5 != "" || $4 == "-") { print $1 " " $2 " " $3 }')
  bcount=$(printf '%s\n' "$broken" | grep -c . || true)
  if [ "$bcount" -gt 0 ]; then
    warn "$label: pg_hba_file_rules reports $bcount rule(s) with an error or no auth method: the file is not clean"
    problems=1
  fi

  newer=$(wall_psql -h "$plain" -p "$port" -U "$urole" -d "$dbname" -A -t -c \
    "SELECT (pg_stat_file(current_setting('hba_file'))).modification > pg_conf_load_time()" 2>/dev/null)
  newer_rc=$?
  if [ "$newer_rc" -ne 0 ]; then
    warn "$label: pg_hba.conf could not be compared with the last reload (psql exit $newer_rc; it needs superuser or pg_read_server_files)"
    problems=1
  elif [ "$newer" = "t" ]; then
    warn "$label: pg_hba.conf changed after the last reload: the server may enforce older rules (reload it: pg_ctl -D <data directory> reload)"
    problems=1
  fi

  if [ "$problems" -eq 0 ]; then
    ok "$label: no trust or peer rule, passwordless connection refused on $refused_paths ($refused_n probes), pg_hba.conf not newer than the last reload$note"
  fi
}
# PostgreSQL URLs in .env (serving and owner). Both are credentials: a .env that carries either must be readable by
# its owner only. Key names and the file mode are printed, never the values. No PostgreSQL key in .env: silent.
if grep -qE '^MARVEEN_PG_(MIGRATE_)?URL=[^[:space:]]' .env 2>/dev/null; then
  if [ "$(uname -s)" = "Darwin" ]; then pg_mode=$(stat -L -f '%Lp' .env 2>/dev/null); else pg_mode=$(stat -L -c '%a' .env 2>/dev/null); fi
  pg_keys=$(grep -oE '^MARVEEN_PG_(MIGRATE_)?URL=[^[:space:]]+' .env | cut -d= -f1 | tr '\n' ' ')
  if [ -n "$pg_mode" ] && [ $(( 8#$pg_mode & 0177 )) -eq 0 ]; then
    ok ".env holds ${pg_keys}(mode $pg_mode): owner-only"
  else
    fail ".env holds ${pg_keys}with mode ${pg_mode:-unknown}: must be 0600 (chmod 600 .env)"
  fi
  if grep -qE '^MARVEEN_PG_MIGRATE_URL=[^[:space:]]' .env 2>/dev/null; then
    warn "MARVEEN_PG_MIGRATE_URL is in .env: the owner credentials sit next to the serving process; use it for a migration run, then remove it"
  fi
  pg_hba_wall_check
fi
# Auth: mirrors claudeAuthPresent() in src/web/routes/onboarding.ts -- there are
# five legs, and only the first two live in .env. Checking .env alone reported a
# perfectly authenticated macOS install (Keychain leg) as broken.
# The Keychain probe is presence-only (no `-w`), so the secret never leaves it.
API_KEY=$(grep -E "^ANTHROPIC_API_KEY=" .env 2>/dev/null | head -1 | cut -d= -f2-)
OAUTH=$(grep -E "^CLAUDE_CODE_OAUTH_TOKEN=" .env 2>/dev/null | head -1 | cut -d= -f2-)
if [ -n "$API_KEY" ]; then
  ok "Claude auth: present (.env API key)"
elif [ -n "$OAUTH" ]; then
  ok "Claude auth: present (.env OAuth token)"
elif [ -s "$HOME/.claude/.credentials.json" ]; then
  ok "Claude auth: present (~/.claude/.credentials.json)"
elif [ -s "store/.claude-oauth-token" ]; then
  ok "Claude auth: present (fleet setup-token in store/)"
elif [ "$(uname -s)" = "Darwin" ] && /usr/bin/security find-generic-password \
     -s "Claude Code-credentials" -a "$(id -un)" >/dev/null 2>&1; then
  ok "Claude auth: present (macOS Keychain)"
else
  fail "Claude auth: no credential found (env, credentials.json, fleet token, Keychain)"
fi

# --- Claude headless auth (official: long-lived setup-token) ---
echo -e "\n${BOLD}Claude headless auth${RESET}"
if grep -qE '^CLAUDE_CODE_OAUTH_TOKEN="?sk-ant-oat01-' .env 2>/dev/null; then
  ok "Headless token: long-lived setup-token configured (CLAUDE_CODE_OAUTH_TOKEN, ~1 year)"
elif grep -qE '^CLAUDE_CODE_OAUTH_TOKEN=' .env 2>/dev/null; then
  warn "CLAUDE_CODE_OAUTH_TOKEN set, but not sk-ant-oat01- format (may be the wrong type)"
elif [ "$(uname -s)" = "Darwin" ] && /usr/bin/security find-generic-password \
     -s "Claude Code-credentials" -a "$(id -un)" >/dev/null 2>&1; then
  ok "Headless token: not set, but the macOS Keychain holds a Claude login (interactive sessions are fine; only add a setup-token if you run agents headless)"
else
  warn "CLAUDE_CODE_OAUTH_TOKEN missing -- run: claude setup-token, then put it in .env"
fi
# .credentials.json is now only a legacy fallback (setup-token takes precedence), not critical if expired.
CREDS="$HOME/.claude/.credentials.json"
if [ -f "$CREDS" ]; then
  HOURS_LEFT=$(python3 -c "import json,time; o=json.load(open('$CREDS')).get('claudeAiOauth',{}); e=o.get('expiresAt',0); print(round((e-time.time()*1000)/3600000,1) if e else -1)" 2>/dev/null)
  [ "$HOURS_LEFT" != "-1" ] && echo "  (legacy .credentials.json: ${HOURS_LEFT}h left -- not critical alongside the setup-token)"
fi

# --- Ledger hook scripts ---
echo -e "\n${BOLD}Hook scripts${RESET}"
for f in scripts/hooks/ledger-capture.py scripts/hooks/ledger-outbound.py scripts/hooks/ledger-replay.py; do
  if [ -f "$f" ]; then ok "$f"; else fail "$f missing"; fi
done

# --- Stale global hook copies ---
# Some hooks are deliberately installed as a synced copy under ~/.claude/hooks/ (the install-*-hook.sh scripts
# refresh these on every deploy, so repo and global copy stay byte-identical -- that is fine). A STALE copy is
# different: it was copy-pasted once, the repo version was later fixed (e.g. the shared-token retirement in
# auto-skillify.py), and the global copy kept running the old code because nothing re-synced it. Flag only a
# same-name file whose CONTENT has drifted from the repo version; an identical synced copy is not a finding.
GLOBAL_HOOKS_DIR="${HOME}/.claude/hooks"
if [ -d "$GLOBAL_HOOKS_DIR" ]; then
  DUP_FOUND=0
  for repo_hook in scripts/hooks/*.py; do
    [ -f "$repo_hook" ] || continue
    base="$(basename "$repo_hook")"
    global_copy="$GLOBAL_HOOKS_DIR/$base"
    if [ -f "$global_copy" ] && ! diff -q "$repo_hook" "$global_copy" >/dev/null 2>&1; then
      fail "stale global copy: $global_copy has drifted from $repo_hook -- point the hook command at the repo path and rename the copy to .stale"
      DUP_FOUND=1
    fi
  done
  [ "$DUP_FOUND" -eq 0 ] && ok "no global hook copy has drifted from its repo counterpart (scripts/hooks/*)"
fi

# --- Agent tokens ---
# Each agent signs its dashboard calls with its own token file (agents/<id>/.agent-token, the main
# agent's in the project root) and the operator scripts use store/.operator-token. They are not in the
# backup, so a restored install lacks them until the issuer runs. There is no shared-token fallback any
# more, so a missing or stale one is a failure, not a warning.
echo -e "\n${BOLD}Agent tokens${RESET}"
# `agent-tokens check` is read-only and compares every token file with the database: a file that is
# present but not (or no longer) an active token for its subject is as useless as a missing one, which
# a presence test cannot see (an older database restored under newer files). Exit 1 = findings; any
# other failure (no node_modules, no tsx) falls back to the presence test below.
TOKEN_CHECK_OUT="$(npm run --silent agent-tokens -- check 2>/dev/null)"
TOKEN_CHECK_RC=$?
if [ "$TOKEN_CHECK_RC" -eq 0 ]; then
  ok "Agent tokens: every token file matches an active token (main agent, agents, operator)"
elif [ "$TOKEN_CHECK_RC" -eq 1 ] && [ -n "$TOKEN_CHECK_OUT" ]; then
  while IFS="$(printf '\t')" read -r t_subject t_status t_role t_path t_detail; do
    [ -n "$t_subject" ] && [ "$t_status" != "ok" ] || continue
    # A stray extra active row is only cleared by a rotation; a plain issue would keep the valid file.
    t_rotate=""
    [ "$t_status" = "multiple_active" ] && t_rotate=" --rotate"
    case "$t_subject" in
      operator) t_fix="npm run agent-tokens -- issue-operator${t_rotate}" ;;
      shared)   t_fix="npm run agent-tokens -- rotate-shared" ;;
      *)        t_fix="npm run agent-tokens -- issue ${t_subject}${t_rotate}" ;;
    esac
    fail "token ${t_subject}: ${t_status}${t_detail:+ (${t_detail})} -- run: ${t_fix}"
  done <<EOF
$TOKEN_CHECK_OUT
EOF
else
  MAIN_ID="$(grep -E '^MAIN_AGENT_ID=' .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"' ')"
  MISSING_TOKENS=""
  [ -f ".agent-token" ] || MISSING_TOKENS="$MISSING_TOKENS ${MAIN_ID:-main}"
  for d in agents/*/; do
    [ -f "${d}CLAUDE.md" ] || [ -f "${d}agent-config.json" ] || continue
    [ -f "${d}.agent-token" ] || MISSING_TOKENS="$MISSING_TOKENS $(basename "$d")"
  done
  if [ -n "$MISSING_TOKENS" ]; then
    fail "no agent token for:${MISSING_TOKENS} -- run: npm run agent-tokens -- issue"
  else
    ok "Agent tokens: present for the main agent and every agent (agent-tokens check could not run)"
  fi
  if [ -f "store/.operator-token" ]; then ok "Operator token: present"; else fail "store/.operator-token missing -- run: npm run agent-tokens -- issue-operator"; fi
fi

# --- Shared token go-live gate (informational, never a failure) ---
# TOKEN_SHADOW_WINDOW_START=YYYY-MM-DD in .env is the first UTC day of the measurement clock (see
# scripts/token-shadow-gate.py). The line shows where the gate stands; without the operator's
# attestations (--uptime-confirmed, --dry-run-clean) an INCONCLUSIVE here is expected, so it is
# informational only. Each run makes one canary call (caller gate-canary) the gate excuses.
GATE_START="$(grep -E '^TOKEN_SHADOW_WINDOW_START=' .env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"' ')"
if [ -n "$GATE_START" ] && command -v python3 >/dev/null 2>&1; then
  GATE_STATE="$(python3 scripts/token-shadow-gate.py --window-start "$GATE_START" --json 2>/dev/null | python3 -c 'import sys, json; print(json.load(sys.stdin)["state"])' 2>/dev/null)"
  echo -e "\n${BOLD}Shared token gate${RESET}"
  ok "token-shadow-gate: ${GATE_STATE:-INCONCLUSIVE} (window start ${GATE_START}); details: python3 scripts/token-shadow-gate.py --window-start ${GATE_START}"
fi

# --- Dashboard API ---
echo -e "\n${BOLD}Dashboard${RESET}"
if [ -f "store/.operator-token" ]; then
  HTTP_ERR="$(DASHBOARD_BASE_URL="http://localhost:${WEB_PORT}" bash scripts/agent-api.sh --token operator --max-time 5 GET /api/agents 2>&1 >/dev/null)"
  if [ -z "$HTTP_ERR" ]; then
    ok "Dashboard API: responding (HTTP 200)"
  else
    fail "Dashboard API: ${HTTP_ERR#agent-api: }"
  fi
else
  fail "no operator token (store/.operator-token missing): npm run agent-tokens -- issue-operator"
fi

# --- Database ---
echo -e "\n${BOLD}Database${RESET}"
MEM=$(api_get /api/memories/stats | python3 -c "import sys, json; print(json.load(sys.stdin)['total'])" 2>/dev/null)
if [ -n "$MEM" ]; then
  ok "Database: alive via the dashboard ($MEM memories)"
else
  fail "Database: the dashboard could not read the memory count"
fi
# A PostgreSQL install started under MARVEEN_PG_ALLOW_NEWER_DATABASE=1 on a schema newer than its build: the running
# dashboard is the truth (the override is read from its process environment only), so the doctor asks its API. No
# answer (an older dashboard, or one that is down) adds no line: the checks above already report a dashboard that is
# down. Versions only, never a URL.
PG_NEWER=$(api_get /api/admin/pg-runtime-status | python3 -c "
import sys, json
d = json.load(sys.stdin)
if d.get('backend') == 'pg' and d.get('runningOnNewerDatabase') is True:
    print('database %s, this build ships %s' % (d.get('databaseHighest'), d.get('shippedHighest')))
" 2>/dev/null)
if [ -n "$PG_NEWER" ]; then
  warn "Database: running on a newer database ($PG_NEWER); MARVEEN_PG_ALLOW_NEWER_DATABASE is on"
fi

# --- Scheduled tasks ---
echo -e "\n${BOLD}Scheduled tasks${RESET}"
if [ -d ~/.claude/scheduled-tasks ]; then
  ENABLED=0; DISABLED=0
  for d in ~/.claude/scheduled-tasks/*/; do
    enabled=$(python3 -c "import json; c=json.load(open('$d/task-config.json')); print(c.get('enabled', True))" 2>/dev/null)
    name=$(basename "$d")
    if [ "$enabled" = "True" ]; then
      ok "$name: active"
      ENABLED=$((ENABLED+1))
    else
      warn "$name: disabled"
      DISABLED=$((DISABLED+1))
    fi
  done
  [ "$ENABLED" -eq 0 ] && warn "No active scheduled task"
else
  warn "~/.claude/scheduled-tasks does not exist"
fi

# --- Recent failures log ---
echo -e "\n${BOLD}Failures (last 24h)${RESET}"
if [ -f "store/channels-failures.log" ]; then
  RECENT=$(find store/channels-failures.log -mmin -1440 2>/dev/null)
  if [ -n "$RECENT" ]; then
    COUNT=$(wc -l < store/channels-failures.log)
    warn "channels-failures.log: $COUNT entries"
    tail -3 store/channels-failures.log | while read line; do echo "    $line"; done
  else
    ok "No recent failures"
  fi
else
  ok "No failure log"
fi

# --- Summary ---
echo ""
if [ "$FAIL" -eq 0 ]; then
  echo -e "${GREEN}${BOLD}All OK.${RESET}\n"
else
  echo -e "${RED}${BOLD}There are failures -- check the ✗ lines above.${RESET}\n"
fi
exit "$FAIL"
