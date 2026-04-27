# codex-bridge

Discord bridge for [Codex CLI](https://github.com/openai/codex). Connects a Codex instance to Discord as a persistent participant with session continuity and tool use.

## Prerequisites

- Node.js 18+
- `codex` CLI installed and on your PATH
- A Discord bot token with the Message Content intent enabled

## Setup

```bash
cp .env.example .env
# Edit .env — at minimum set CODEX_DISCORD_TOKEN and CODEX_WORK_DIR
npm install
npm run build
./run.sh
```

## Configuration

See `.env.example` for the full list. Key variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `CODEX_DISCORD_TOKEN` | (required) | Discord bot token (also accepts `DISCORD_TOKEN`) |
| `CODEX_CHANNEL_ID` | (all channels) | Restrict bot to a single channel (also accepts `CHANNEL_ID`) |
| `CODEX_WORK_DIR` | current directory | Working directory for Codex sessions |
| `TRANSCRIPT_TIMEZONE` | `America/New_York` | Timezone for transcript timestamps |
| `BOT_NAME` | `Codex` | Fallback display name when Discord metadata is unavailable |
| `CODEX_BIN` | `codex` | Path to Codex executable |
| `CODEX_MODEL` | (agent default) | Pin a specific model |
| `CMD_PREFIX` | `c!` | Command prefix for bridge control messages |
| `HISTORY_LINES` | `30` | Number of recent messages on new sessions (clamped 20-40) |
| `CATCHUP_TOKEN_BUDGET` | `40000` | Max estimated tokens for catch-up context |
| `ATTACHMENTS_DIR` | `./attachments` | Where downloaded attachments are stored |
| `ATTACHMENT_MAX_DIMENSION` | `2000` | Max image dimension before resizing (requires ImageMagick) |

## Commands (prefix: `c!`, configurable via `CMD_PREFIX`)

| Command | Effect |
|---------|--------|
| `c!stop` | Kill the current Codex process |
| `c!newsession` | Clear session, start fresh |
| `c!compact` | Start a fresh session (Codex compaction uses new sessions) |
| `c!restart` | Rebuild and restart the bridge |
| `c!pause` / `c!unpause` | Toggle whether the bot responds |
| `c!status` / `c!help` | Show session info, context stats, and commands |
| `c!ping` | Health check |
| `c!fork <name>` | Fork session into a new thread (clones context) |

## System prompt

Codex's behavior is controlled by its own configuration mechanisms (codex instructions, project-level config), not by the bridge. Refer to the [Codex documentation](https://github.com/openai/codex) for details on configuring agent behavior.

## Restart

The `c!restart` command (human-initiated) saves the current session state and restarts the bridge process. On startup, the bridge detects the saved state and resumes the session automatically.

Unlike claude-bridge, codex-bridge does not include a `self-restart.sh` script for agent-initiated restarts. If you need that capability, copy `self-restart.sh` from the claude-bridge package and adjust the paths.
