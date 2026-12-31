# 20 - Installation

## Overview

Installation starts with a single command. The setup wizard walks you through all configuration, then starts the background services automatically.

**Estimated time:** 10–15 minutes (depending on network speed and model downloads).

## 1. Clone the repository

```bash
git clone https://github.com/cett/marveen.git
cd marveen
```

> If you are installing from your own fork, use your forked repository URL. The installer is source-agnostic.

## 2. Run the installer

### macOS / Linux

```bash
./install.sh
```

The script detects your operating system and launches the appropriate installer:
- `install-macos.sh` — macOS
- `install-linux.sh` — Linux (Ubuntu/Debian, Fedora/RHEL)

### Windows

Installing on Windows (WSL 2) does not work at the moment; do not use it.

### Custom port

The default dashboard port is 3420. To use a different port:

```bash
./install.sh --port 3421
# or
WEB_PORT=3421 ./install.sh
```

## 3. Wizard steps

### Language

```
  🌍  1. Magyar (HU)    2. English (EN)
  Language / Nyelv [1/2, default: 1]:
```

### Prerequisite check

The installer checks for: Node.js (v20+), npm, tmux, git, Bun, Claude Code CLI. Missing tools are installed automatically (macOS: Homebrew, Linux: apt/dnf).

On macOS 10.15–13 you will see a warning about Homebrew's limited support and a confirmation prompt before proceeding.

### Claude Code authentication

**Step 1: operator login (terminal)**

```
Claude Code login (y/n)?
```

This runs `claude auth login` for the browser-based OAuth flow.

**Step 2: service token (for background services)**

The browser login only authenticates your terminal session. Background services cannot access the Keychain, so they need a separate token.

1. Open a **separate** terminal
2. Run: `claude setup-token`
3. Paste the printed token here

```
OAuth token: sk-ant-oat01-...
```

If you skip this, the services will not start. You can provide the token later with `scripts/auth.sh`.

On macOS the installer also makes an early headless check (`claude --print`). It checks the Claude login of the terminal you are sitting at (what the Telegram pairing step uses), not the credential of the background services: the token you just entered is not saved yet at that point, and the services' own credential is checked separately further down. A failure here is a warning, not a prediction that the agents will fail; if you want to use `claude` from that terminal, run `claude /login`.

### Personal information

```
Your name:
```

This sets `OWNER_NAME` in the configuration — the agent uses this name to refer to you. It only goes into `.env` and is not public.

### Channel selection

```
  1. Telegram
  2. Slack
  3. Discord
```

**Telegram (recommended):**

1. Open `@BotFather` in Telegram
2. Send `/newbot`
3. Give the bot a name
4. Paste the token you receive here

The installer validates the token against the Telegram API. It warns you if:
- the token is invalid
- the bot is bound to a webhook (must be removed)
- the token is already in use by another system (409 Conflict)

**Slack:**

Requires a bot token (xoxb-...) and an app token (xapp-...). The script configures `managed-settings.json` so Claude Code accepts the Slack channel plugin.

**Discord:**

Requires a bot token, a channel ID, and your own Discord user ID. The user ID is used for pairing (approving unknown users).

### Agent name

```
Bot name [Fleetward]:
```

This becomes the tmux session name, the launchd/systemd service name, and the agent identifier (converted to lowercase ASCII with dashes). For example "My Assistant" → `my-assistant`.

### Tenant display name (optional)

```
Tenant display name [press Enter to skip]:
```

The name shown on the dashboard. If blank, the agent name is used.

### Dependency installation

The installer performs these steps automatically:

1. `npm install` - npm packages
2. `npm run build` - TypeScript compilation
3. Ollama installation (if missing) + `nomic-embed-text` model download
4. Whisper installation (optional: mlx-whisper on Apple Silicon, openai-whisper elsewhere)
5. ffmpeg installation (optional)
6. Go + bumblebee installation (optional, supply-chain scanner)

### Configuration

The installer creates:

- `.env` — main configuration (bot token, channel, port)
- `store/` - runtime state (tokens, markers, etc.; the database is PostgreSQL and is not here)
- `CLAUDE.md` — agent personality and configuration file (generated from template)
- `SOUL.md` — agent tone and behavior file (generated from template)
- `~/.claude/channels/<provider>/` — channel-specific configuration
- `~/.claude/scheduled-tasks/` — default scheduled tasks
- `~/.claude/skills/` — seed skills

### Background service installation

**macOS:** LaunchAgent (auto-start on login)

```
~/Library/LaunchAgents/com.<agent-id>.dashboard.plist
~/Library/LaunchAgents/com.<agent-id>.channels.plist
```

**Linux:** systemd user units (auto-start on login)

```
~/.config/systemd/user/marveen-dashboard.service
~/.config/systemd/user/marveen-channels.service
```

## 4. First start

The installer starts the services automatically. Open the dashboard:

```
http://localhost:3420
```

If you changed the port, use that port instead.

On macOS the installer only prints "successfully installed" when both launchd services were seen running. If one of them did not start, the closing banner says that the services are NOT running yet, repeats which unit is missing and the repair command last (it registers the unit with `launchctl bootstrap` first and then runs `launchctl kickstart`, so one copy-paste works whether or not the unit was registered), and the installer exits with status 3. A scripted install (CI, ssh) therefore stops instead of reporting a healthy install; status 1 stays the code for a build that aborted.

## 5. Telegram pairing

On first run, the agent waits for pairing. Send a message to your bot in Telegram — the pairing flow starts, and `ALLOWED_CHAT_ID` is set automatically.

## Re-running / updating

Running the installer again is not an update. It offers the current `BOT_NAME` as the default and keeps `MAIN_AGENT_ID`. It merges `.env` key by key: lines it does not write stay, `BRAND_NAME` and `SERVICE_ID` keep their value, and a skipped token or pairing does not clear the saved one. `WEB_PORT` keeps its `.env` value too, unless you pass `--port` or set the environment variable; without any of them it is 3420. The service units are named after the `SERVICE_ID` in `.env`, or after `MAIN_AGENT_ID` when there is none. A `CLAUDE.md` with content is kept as it is; a missing or empty one is generated from the template. `./update.sh --regen-claudemd` renders it again and saves a copy first. `SOUL.md`, existing scheduled tasks and existing skills are kept.

The installer stops with a message on a bot name with a quote, apostrophe, angle bracket, ampersand, dollar sign, backtick, backslash or line break, and on a `MAIN_AGENT_ID` in `.env` that is not letters, digits, dash and underscore starting with a letter or digit.

For updates use `update.sh`:

```bash
./update.sh
```

## Troubleshooting

**"Agents won't start"**

Check whether the service token is present:

```bash
# macOS / Linux
grep CLAUDE_CODE_OAUTH_TOKEN .env
ls -la store/.claude-oauth-token
```

If missing:

```bash
bash scripts/auth.sh
```

**"npm install failed" on macOS (EACCES)**

The global npm directory is root-owned. The installer tries to fix this automatically; if it fails, follow the printed instructions (use `nvm` or change the npm prefix).

**Dashboard unreachable**

Check the service status:

```bash
# macOS
launchctl list | grep <agent-id>

# Linux
systemctl --user status marveen-dashboard
```

---

*Next: [21 - Configuration](21-configuration.md)*
