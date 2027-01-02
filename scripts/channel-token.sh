#!/usr/bin/env bash
# May the main agent be started without its channel? Sourced by channels.sh and both installers; src/web/main-channel-token.ts
# holds the same rule for the dashboard (the two are held in step by one test).
#
# The channel is dropped only when BOTH hold: the installer left the marker store/.no-channel (a first install that ended
# without a bot token), AND no token line is found. The token search cannot see every place a plugin reads from (another
# CLAUDE_CONFIG_DIR, a settings.json env block, a shell rc, an unreadable file), so on its own it must never cost an existing
# install its channel: in doubt the channel stays on.
#
# Only the existence of a non-empty token line is judged: the value is never read into a variable or printed. A provider that
# is not listed here (it pairs without a token line) always counts as configured.
main_channel_token_present() { # main_channel_token_present <install-dir> <provider>
  local dir="$1" provider="$2" key state="" f
  case "$provider" in
    telegram) key=TELEGRAM_BOT_TOKEN; state="${TELEGRAM_STATE_DIR:-}" ;;
    discord)  key=DISCORD_BOT_TOKEN;  state="${DISCORD_STATE_DIR:-}" ;;
    slack)    key=SLACK_BOT_TOKEN;    state="${SLACK_STATE_DIR:-}" ;;
    *) return 0 ;;
  esac
  for f in "${state:+$state/.env}" "$HOME/.claude/channels/$provider/.env" "$dir/.claude/channels/$provider/.env" "$dir/.env"; do
    [ -n "$f" ] && [ -f "$f" ] || continue
    grep -qE "^[[:space:]]*(export[[:space:]]+)?${key}=[\"']?[^\"'[:space:]]" "$f" && return 0
  done
  return 1
}

# True = run the main agent without a channel. A token seen once removes the marker for good, so a token that later moves out
# of sight does not take the channel with it.
main_channel_dropped() { # main_channel_dropped <install-dir> <provider>
  local marker="$1/store/.no-channel"
  [ -f "$marker" ] || return 1
  if main_channel_token_present "$1" "$2"; then
    rm -f "$marker"
    return 1
  fi
  return 0
}

# For the installers. <first-install> is 1 only when the install had no .env before this run: an existing install never gets
# the marker.
main_channel_mark_first_install() { # main_channel_mark_first_install <install-dir> <provider> <first-install: 1|0>
  [ "$3" = "1" ] || return 0
  main_channel_token_present "$1" "$2" && return 0
  mkdir -p "$1/store" && : >"$1/store/.no-channel"
}
