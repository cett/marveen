#!/usr/bin/env bash
# Does the main agent have a channel at all, i.e. a bot token somewhere something reads it? Sourced by channels.sh and both
# installers; src/web/main-channel-token.ts holds the same rule for the dashboard (the two are held in step by one test).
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
