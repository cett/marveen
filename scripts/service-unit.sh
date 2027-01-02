#!/bin/bash
# Which id the installed service units carry. Sourced by start.sh, stop.sh and auth.sh, after install-lang.sh
# (env_bare_value, _t).
#
# The installers name the launchd labels and the systemd units after SERVICE_ID, while an older install only has
# MAIN_AGENT_ID, and on some installs the two differ. The id whose unit files EXIST is the one to address, so
# these scripts never act on a name that was never installed. The tmux session stays keyed by MAIN_AGENT_ID.

# service_unit_exists ID: ID has an installed dashboard or channels unit file (launchd or systemd --user).
service_unit_exists() {
  local svc
  for svc in dashboard channels; do
    [ -f "$HOME/Library/LaunchAgents/com.$1.$svc.plist" ] && return 0
    [ -f "$HOME/.config/systemd/user/$1-$svc.service" ] && return 0
  done
  return 1
}

# service_unit_candidates ENV_FILE: SERVICE_ID (when set), then MAIN_AGENT_ID (default "fleetward"), one per line.
# A value outside the identifier alphabet is dropped: it is never turned into a path or a unit name.
service_unit_candidates() {
  local service main id
  service="$(env_bare_value SERVICE_ID "$1")"
  main="$(env_bare_value MAIN_AGENT_ID "$1")"
  main="${main:-fleetward}"
  [ "$service" = "$main" ] && service=""
  for id in "$service" "$main"; do
    [[ "$id" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]] && printf '%s\n' "$id"
  done
  return 0
}

# service_unit_id ENV_FILE: prints the first candidate that has installed units. rc 1, nothing printed, if none has.
service_unit_id() {
  local id
  for id in $(service_unit_candidates "$1"); do
    if service_unit_exists "$id"; then printf '%s' "$id"; return 0; fi
  done
  return 1
}

# service_units_missing ENV_FILE: the message for that case, on stderr, naming the ids that were looked for.
service_units_missing() {
  echo "✗ $(_t service.units_missing) $(service_unit_candidates "$1" | tr '\n' ' ')" >&2
}
