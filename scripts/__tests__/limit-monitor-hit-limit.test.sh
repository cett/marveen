#!/bin/bash
# Contract test for scripts/limit-monitor.sh: the "You've hit your <wording>
# limit" lines (weekly, N-hour) must raise a signal, a line that only mentions
# the monitor must not.
# Run: bash scripts/__tests__/limit-monitor-hit-limit.test.sh
#
# A signal is visible as the state file: the monitor writes it only when a
# candidate line was found (the healthy path writes the heartbeat instead).
# The real script runs in a throwaway install dir; a stub tmux keeps the live
# fleet panes out of the result, and HOME points at an empty directory so no
# bot token is found and nothing is sent.

set -u

# Hermetic: inside an agent session the inherited channel state dirs point at live tokens.
unset TELEGRAM_STATE_DIR SLACK_STATE_DIR DISCORD_STATE_DIR GOOGLECHAT_STATE_DIR TEAMS_STATE_DIR
unset TMUX TMUX_PANE

SRC="$(cd "$(dirname "$0")/../.." && pwd)"
BASE="$(mktemp -d)"
trap 'rm -rf "$BASE"' EXIT
FAILED=0

mkdir -p "$BASE/scripts/lib" "$BASE/store" "$BASE/home" "$BASE/bin"
cp "$SRC/scripts/limit-monitor.sh" "$BASE/scripts/limit-monitor.sh"
printf 'ALLOWED_CHAT_ID=1\nMAIN_AGENT_ID=test-agent\n' > "$BASE/.env"
printf '#!/bin/sh\nexit 0\n' > "$BASE/bin/tmux"
# md5sum is missing on macOS: without it the signal hash is empty and the monitor
# takes the "already alerted" branch before it writes the state file.
printf '#!/bin/sh\ncat >/dev/null\necho stub-hash\n' > "$BASE/bin/md5sum"
chmod +x "$BASE/bin/tmux" "$BASE/bin/md5sum"

# run_case <expect: signal|quiet> <name> <log line>
run_case() {
  local expect="$1" name="$2" line="$3"
  rm -f "$BASE/store/.limit-monitor-state" "$BASE/store/.limit-monitor-heartbeat"
  printf '%s\n' "$line" > "$BASE/store/channels.log"
  HOME="$BASE/home" PATH="$BASE/bin:$PATH" bash "$BASE/scripts/limit-monitor.sh" >/dev/null 2>&1
  local got=quiet
  [ -e "$BASE/store/.limit-monitor-state" ] && got=signal
  if [ "$got" = "$expect" ]; then
    echo "  PASS  $name"
  else
    echo "  FAIL  $name (expected $expect, got $got)"
    FAILED=1
  fi
}

echo "limit-monitor: hit-your-limit wordings"
run_case signal "weekly limit line raises a signal" "  ⎿  You've hit your weekly limit · resets 6am (Europe/Budapest)"
run_case signal "5-hour limit line raises a signal" "  ⎿  You've hit your 5-hour limit · resets 10:30am (UTC)"
run_case signal "session limit line raises a signal" "  ⎿  You've hit your session limit · resets 5:50pm"
run_case quiet  "a line that only names the monitor stays quiet" "limit-monitor: You've hit your 5-hour limit"
run_case quiet  "a model-name limit line stays quiet (only the closed wording list alerts)" "  ⎿  You've hit your Fable limit · resets 10pm"
run_case quiet  "a non-quota limit line (credit card limit) stays quiet" "  ⎿  You've hit your credit card limit"

if [ "$FAILED" -eq 0 ]; then
  echo "ALL PASS"
else
  echo "FAILED"
  exit 1
fi
