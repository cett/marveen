#!/usr/bin/env bash
# Cells for scripts/cutover/env-leftover-check.sh. Every place gets a planted value; no run may print it.
# psql, launchctl and plutil are stubs: nothing of the host is read.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK="$HERE/../cutover/env-leftover-check.sh"
TMP="$(mktemp -d)"
trap 'chmod -R u+rwx "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT
PLANTED='planted-value-7f3a'
fails=0
n=0

pass() { echo "  ok: $1"; }
fail() { echo "  FAIL: $1"; fails=$((fails + 1)); }

mkdir -p "$TMP/bin"
cat >"$TMP/bin/psql" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$STUB_DIR/psql.args"
[ -f "$STUB_DIR/psql.fail" ] && exit 2
cat "$STUB_DIR/psql.rows" 2>/dev/null
exit 0
EOF
cat >"$TMP/bin/launchctl" <<'EOF'
#!/bin/sh
cat "$STUB_DIR/launchctl.$2" 2>/dev/null
exit 0
EOF
cat >"$TMP/bin/plutil" <<'EOF'
#!/bin/sh
for last; do :; done
cat "$last"
EOF
chmod +x "$TMP/bin/psql" "$TMP/bin/launchctl" "$TMP/bin/plutil"

# A fresh, clean installation: every place exists and holds only new names.
fresh() {
  n=$((n + 1))
  R="$TMP/c$n/root"; H="$TMP/c$n/home"; S="$TMP/c$n/sys"; STUB="$TMP/c$n/stub"
  mkdir -p "$R/.claude" "$R/agents/agent-a/.claude-config" "$H/.claude" "$H/Library/LaunchAgents" \
    "$H/.config/systemd/user" "$S/run/secrets" "$S/etc" "$STUB"
  echo "FLEET_PG_URL=$PLANTED" >"$R/.env"
  echo "export FLEET_STORE_DIR=$PLANTED" >"$H/.zshrc"
  printf '{"env":{"FLEET_ROOT":"%s"}}' "$PLANTED" >"$H/.claude/settings.json"
  echo 'task-a true' >"$STUB/psql.rows"
}

# run [VAR=value ...] leaves the output in OUT and the exit code in RC.
run() {
  OUT="$(env -i PATH="$TMP/bin:$PATH" STUB_DIR="$STUB" "$@" \
    bash "$CHECK" --root "$R" --home "$H" --system-root "$S" --host db.invalid --port 1 2>&1)"
  RC=$?
}

expect() {
  local label="$1" rc="$2" text="$3"
  if [ "$RC" != "$rc" ]; then fail "$label: exit $RC, wanted $rc: $OUT"; return; fi
  case "$OUT" in *"$text"*) ;; *) fail "$label: no '$text' in: $OUT"; return ;; esac
  case "$OUT" in *"$PLANTED"*) fail "$label: the planted value is in the output"; return ;; esac
  pass "$label"
}

fresh; run
expect 'a clean installation passes' 0 'GO: no old key found'
case "$(cat "$STUB/psql.args")" in
  *'-U fleet_backup -d fleet'*'SET row_security = off'*) pass 'schedules are read as the backup role with row_security off' ;;
  *) fail "psql arguments: $(cat "$STUB/psql.args")" ;;
esac

fresh; echo "MARVEEN_PG_URL=$PLANTED" >>"$R/.env"; run
expect '.env' 1 'FOUND MARVEEN_PG_URL in'

fresh; echo "MARVEEN_AGENT_ID=$PLANTED" >"$R/agents/agent-a/.env"; run
expect 'an agent .env' 1 'FOUND MARVEEN_AGENT_ID in'

fresh; echo "$PLANTED" >"$S/run/secrets/MARVEEN_PG_MIGRATE_URL"; run
expect 'a secret mount, by file name' 1 'FOUND MARVEEN_PG_MIGRATE_URL in'

fresh; printf '<key>MARVEEN_ROOT</key><string>%s</string>\n' "$PLANTED" >"$H/Library/LaunchAgents/a.plist"; run
expect 'a launchd plist' 1 'FOUND MARVEEN_ROOT in'

fresh; printf 'Environment="MARVEEN_WEB_PORT=%s"\n' "$PLANTED" >"$H/.config/systemd/user/a.service"; run
expect 'a systemd unit' 1 'FOUND MARVEEN_WEB_PORT in'

fresh; printf '{"env":{"MARVEEN_STORE_DIR":"%s"}}' "$PLANTED" >"$R/agents/agent-a/.claude-config/settings.json"; run
expect 'a settings env block' 1 'FOUND MARVEEN_STORE_DIR in'

fresh; printf '{"mcpServers":{"a":{"env":{"X":"${MARVEEN_AGENT_ID}","Y":"%s"}}}}' "$PLANTED" >"$R/.mcp.json"; run
expect 'a reference inside an MCP env value' 1 'FOUND MARVEEN_AGENT_ID in'

fresh; printf '{"hooks":{"Stop":[{"hooks":[{"command":"MARVEEN_ROOT=%s true"}]}]}}' "$PLANTED" >"$R/.claude/settings.json"; run
expect 'a hook command' 1 'FOUND MARVEEN_ROOT in'

fresh; printf '{"history":["MARVEEN_PG_URL"],"env":{}}' >"$H/.claude.json"; run
expect 'prompt history is not a setting' 0 'GO'

fresh; echo "export MARVEEN_PG_URL=$PLANTED" >"$H/.zprofile"; run
expect 'a shell rc file' 1 'FOUND MARVEEN_PG_URL in'

fresh; echo "task-b MARVEEN_STORE_DIR=$PLANTED ./run.sh" >>"$STUB/psql.rows"; run
expect 'a command schedule, named by id' 1 'FOUND MARVEEN_STORE_DIR in schedule task-b'

fresh; run MARVEEN_PG_URL="$PLANTED"
expect 'the shell environment' 1 'FOUND MARVEEN_PG_URL in the shell environment'

fresh; echo "$PLANTED" >"$STUB/launchctl.MARVEEN_PG_MIGRATE_URL"; run
expect 'the launchd environment' 1 'FOUND MARVEEN_PG_MIGRATE_URL in the launchd environment'

fresh; echo "TOKEN=xxMARVEEN_AGENT_ID" >>"$R/.env"; run
expect 'the prefix inside a longer word is not a key' 0 'GO'

fresh; : >"$STUB/psql.fail"; run
expect 'a failing psql is a NO-GO' 2 'command schedules (psql failed)'

fresh; printf 'not json %s' "$PLANTED" >"$R/.mcp.json"; run
expect 'an unparsable settings file is a NO-GO' 2 'not readable as JSON'

# Root reads everything, so these two cells would prove nothing there.
if [ "$(id -u)" != 0 ]; then
  fresh; chmod 000 "$R/.env"; run
  expect 'an unreadable file is a NO-GO' 2 'ERROR cannot check'
  fresh; chmod 000 "$H/Library/LaunchAgents"; run
  expect 'an unlistable directory is a NO-GO' 2 'ERROR cannot check'
fi

fresh; rm "$R/.env"; run
expect 'a root without .env is refused' 2 'no .env under --root'

echo
if [ "$fails" -eq 0 ]; then echo "env-leftover-check: all cells passed"; exit 0; fi
echo "env-leftover-check: $fails cell(s) FAILED"
exit 1
