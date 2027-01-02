# shellcheck shell=sh
# Shared launchd label for the macOS helper installers. Sourced, not run.
#
# The main units are com.${SERVICE_ID}.dashboard / .channels (install-macos.sh),
# and the progress watchdogs and the other helpers (keepalive probe, channel
# coordinator, channel watchdog) follow the same scheme: a label shared by two
# installs under one user would let the last installer take the helper over. The
# id is read from the install's .env the same way
# install-telegram-progress-hook.sh does (SERVICE_ID, else MAIN_AGENT_ID, else
# fleetward).

# Read one key from a .env file without sourcing it (sourcing would execute it).
_launchd_label_read_env() { # <file> <key>
  _lle_v="$(grep -E "^${2}=" "$1" 2>/dev/null | tail -1)" || return 0
  _lle_v="${_lle_v#*=}"
  case "$_lle_v" in
    '"'*) _lle_v="${_lle_v#\"}"; _lle_v="${_lle_v%\"}" ;;
    "'"*) _lle_v="${_lle_v#\'}"; _lle_v="${_lle_v%\'}" ;;
  esac
  printf '%s' "$_lle_v"
}

# helper_launchd_label <project_dir> <name> -> prints com.<service-id>.<name>
# FLEET_ENV_FILE overrides the .env path (tests only, as in the progress hooks).
helper_launchd_label() {
  _hll_env="${FLEET_ENV_FILE:-$1/.env}"
  _hll_id=""
  if [ -f "$_hll_env" ]; then
    _hll_id="$(_launchd_label_read_env "$_hll_env" SERVICE_ID)"
    [ -n "$_hll_id" ] || _hll_id="$(_launchd_label_read_env "$_hll_env" MAIN_AGENT_ID)"
  fi
  # The id becomes part of a file name and a launchd label: only the slug shape
  # the installer itself produces is accepted. Anything else falls back to the
  # default, and says so -- a silent fallback would hide a second collision.
  case "$_hll_id" in
    '') _hll_id="fleetward" ;;
    *[!A-Za-z0-9_-]*|-*)
      echo "WARN: SERVICE_ID '$_hll_id' is not a valid label part; using 'fleetward'" >&2
      _hll_id="fleetward" ;;
  esac
  printf 'com.%s.%s' "$_hll_id" "$2"
}

# retire_foreign_service_plists <own_label> <name> <project_dir> <plist_dir> <legacy_script>
# Retires com.<other-id>.<name> jobs that are leftovers of THIS install, e.g.
# after the main agent was renamed (old id -> new id) and the installer was
# re-run: the new com.<new-id>.<name> job is written, but nothing removed the
# old-id one, so the daemon ran twice with no lock between the two copies.
#
# A foreign-id plist is retired ONLY when it demonstrably is ours, i.e. it
# references this install's tree (<project_dir>, as an exact value or a path
# prefix, so /x/marveen never matches /x/marveen-2) or the per-user legacy
# script copy <legacy_script> (which every pre-#1305 install shared). A job
# that points into another install's tree is left alone and reported.
# The own label is never touched. Pure glob + grep, bash 3.2 / POSIX sh safe.
retire_foreign_service_plists() {
  _rfp_own="$1"; _rfp_name="$2"; _rfp_dir="$3"; _rfp_pdir="$4"; _rfp_legacy="$5"
  for _rfp_plist in "$_rfp_pdir"/com.*."$_rfp_name".plist; do
    [ -f "$_rfp_plist" ] || continue
    _rfp_label="$(basename "$_rfp_plist" .plist)"
    [ "$_rfp_label" = "$_rfp_own" ] && continue
    if grep -qF "<string>$_rfp_dir</string>" "$_rfp_plist" \
       || grep -qF "<string>$_rfp_dir/" "$_rfp_plist" \
       || grep -qF "<string>$_rfp_legacy</string>" "$_rfp_plist"; then
      launchctl bootout "gui/$(id -u)/$_rfp_label" >/dev/null 2>&1 \
        || launchctl unload "$_rfp_plist" >/dev/null 2>&1 \
        || true
      if rm -f "$_rfp_plist"; then
        echo "  Retired stale launchd job: $_rfp_label (this install is now: $_rfp_own)"
      else
        echo "WARN: could not remove $_rfp_plist" >&2
      fi
    else
      echo "  Left alone: $_rfp_label (does not point at this install; own: $_rfp_own)"
    fi
  done
}
