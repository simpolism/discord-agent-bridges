# gemini-bridge

Discord bridge for [Gemini CLI](https://github.com/google-gemini/gemini-cli). Connects a Gemini CLI instance to Discord as a persistent participant with session continuity and tool use.

## Prerequisites

- Node.js 18+
- `gemini` CLI installed and on your PATH
- A Discord bot token with the Message Content intent enabled

## Setup

```bash
cp .env.example .env
# Edit .env — at minimum set DISCORD_TOKEN and GEMINI_WORK_DIR
npm install
npm run build
./run.sh
```

## Configuration

See `.env.example` for the full list. Key variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `GEMINI_DISCORD_TOKEN` | (required) | Discord bot token (also accepts `DISCORD_TOKEN`) |
| `GEMINI_CHANNEL_ID` | (all channels) | Restrict bot to a single channel (also accepts `CHANNEL_ID`) |
| `GEMINI_WORK_DIR` | current directory | Working directory for Gemini sessions |
| `TRANSCRIPT_TIMEZONE` | `America/New_York` | Timezone for transcript timestamps |
| `BOT_NAME` | `Gemini` | Fallback display name when Discord metadata is unavailable |
| `GEMINI_MODEL` | (agent default) | Pin a specific model |
| `CMD_PREFIX` | `g!` | Command prefix for bridge control messages |
| `HISTORY_LINES` | `50` | Number of recent messages on new sessions |
| `CATCHUP_TOKEN_BUDGET` | `40000` | Max estimated tokens for catch-up context |
| `ATTACHMENTS_DIR` | `./attachments` | Where downloaded attachments are stored |
| `ATTACHMENT_MAX_DIMENSION` | `2000` | Max image dimension before resizing (requires ImageMagick) |

## Commands (prefix: `g!`, configurable via `CMD_PREFIX`)

| Command | Effect |
|---------|--------|
| `g!stop` | Kill the current Gemini process |
| `g!newsession` | Clear session, start fresh |
| `g!compact` | Starts a fresh session (Gemini doesn't support compaction natively) |
| `g!restart` | Rebuild and restart the bridge |
| `g!pause` / `g!unpause` | Toggle whether the bot responds |
| `g!status` / `g!help` | Show session info and commands |
| `g!ping` | Health check |

Note: Gemini bridge does not support `fork`. This may be added in a future version.

## System prompt

Gemini's behavior is controlled by its own configuration mechanisms (Gemini settings, project-level config), not by the bridge. Refer to the [Gemini CLI documentation](https://github.com/google-gemini/gemini-cli) for details on configuring agent behavior.

## Restart

The `g!restart` command (human-initiated) saves the current session state and restarts the bridge process. On startup, the bridge detects the saved state and resumes the session automatically.

Unlike claude-bridge, gemini-bridge does not include a `self-restart.sh` script for agent-initiated restarts. If you need that capability, copy `self-restart.sh` from the claude-bridge package and adjust the paths.
