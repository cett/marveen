#!/bin/bash
# Stop main agent services

INSTALL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# See channels.sh for why we grep instead of `set -a && source`.
if [ -f "$INSTALL_DIR/.env" ]; then
  SLUG="$(grep -E '^MAIN_AGENT_ID=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
  BOT_NAME="$(grep -E '^BOT_NAME=' "$INSTALL_DIR/.env" | head -1 | cut -d= -f2-)"
fi
SLUG="${SLUG:-fleetward}"

FLEET_LANG="$(cat "${INSTALL_DIR}/.lang" 2>/dev/null || echo hu)"
# shellcheck source=../install-lang.sh
source "${INSTALL_DIR}/install-lang.sh"
# shellcheck source=service-unit.sh
source "${INSTALL_DIR}/scripts/service-unit.sh"

echo "${BOT_NAME:-${PRODUCT_NAME}} $(_t stop.stopping)"
OS="$(uname -s)"
UNITS_MISSING=""
if [ "$OS" = "Darwin" ]; then
  if UNIT_ID="$(service_unit_id "$INSTALL_DIR/.env")"; then
    launchctl unload "$HOME/Library/LaunchAgents/com.${UNIT_ID}.dashboard.plist" 2>/dev/null
    launchctl unload "$HOME/Library/LaunchAgents/com.${UNIT_ID}.channels.plist" 2>/dev/null
  else
    UNITS_MISSING=1
  fi
elif [ "$OS" = "Linux" ]; then
  if pidof systemd >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1; then
    if UNIT_ID="$(service_unit_id "$INSTALL_DIR/.env")"; then
      systemctl --user stop "${UNIT_ID}-dashboard" "${UNIT_ID}-channels" 2>/dev/null || true
    else
      UNITS_MISSING=1
    fi
  else
    for svc in dashboard channels; do
      pidfile="$INSTALL_DIR/store/${svc}.pid"
      if [ -f "$pidfile" ]; then
        pid=$(cat "$pidfile")
        kill "$pid" 2>/dev/null || true
        rm -f "$pidfile"
      fi
    done
  fi
fi

# Stop the main channels tmux session. Do NOT kill sub-agent sessions --
# the dashboard restart (update flow) doesn't need them down, and this
# script doesn't bring them back up. Leaving them running keeps the
# update seamless for the operator.
tmux kill-session -t "${SLUG}-channels" 2>/dev/null || true

# No unit to stop: the session above is gone, but the services were not stopped, so do not report success.
if [ -n "$UNITS_MISSING" ]; then
  service_units_missing "$INSTALL_DIR/.env"
  exit 1
fi

echo "✓ ${BOT_NAME:-${PRODUCT_NAME}} $(_t stop.stopped)"
