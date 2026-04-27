# claude-bridge

Discord bridge for [Claude Code](https://docs.anthropic.com/en/docs/claude-code). Connects a Claude Code CLI instance to Discord as a persistent participant with session continuity, tool use, and self-restart capability.

## Prerequisites

- Node.js 18+
- `claude` CLI installed and on your PATH
- A Discord bot token with the Message Content intent enabled

## Setup

```bash
cp .env.example .env
# Edit .env — at minimum set DISCORD_TOKEN and CLAUDE_WORK_DIR
npm install
npm run build
./run.sh
```

## Configuration

See `.env.example` for the full list. Key variables:

| Variable | Default | Description |
|----------|---------|-------------|
| `DISCORD_TOKEN` | (required) | Discord bot token |
| `CHANNEL_ID` | (all channels) | Restrict bot to a single channel |
| `CLAUDE_WORK_DIR` | current directory | Working directory for Claude Code sessions |
| `TRANSCRIPT_TIMEZONE` | `America/New_York` | Timezone for transcript timestamps |
| `BOT_NAME` | `Claude` | Fallback display name when Discord metadata is unavailable |
| `CLAUDE_BIN` | `claude` | Path to Claude Code executable |
| `CLAUDE_MODEL` | (agent default) | Pin a specific model |
| `CLAUDE_EFFORT` | (agent default) | Default thinking effort level |
| `CLAUDE_SYSTEM_PROMPT` | (none) | Inline system prompt (overrides CLAUDE.md) |
| `CLAUDE_SYSTEM_PROMPT_FILE` | (none) | Path to system prompt file |
| `PLAN_USAGE_ENABLED` | `true` | Poll Anthropic usage API via `~/.claude/.credentials.json`. Set to `false` to disable. |
| `HISTORY_LINES` | `50` | Number of recent messages to include on new sessions |
| `CATCHUP_TOKEN_BUDGET` | `40000` | Max estimated tokens for catch-up context |
| `ATTACHMENTS_DIR` | `./attachments` | Where downloaded attachments are stored |
| `ATTACHMENT_MAX_DIMENSION` | `2000` | Max image dimension before resizing (requires ImageMagick) |

## Commands (prefix: `!`)

| Command | Effect |
|---------|--------|
| `!stop` | Kill the current Claude process |
| `!newsession` | Clear session, start fresh |
| `!compact` | Trigger Claude's context compaction |
| `!restart` | Rebuild and restart the bridge |
| `!pause` / `!unpause` | Toggle whether the bot responds |
| `!status` / `!help` | Show session info, context %, model, and commands |
| `!ping` | Health check |
| `!fork <name>` | Fork session into a new thread (clones context) |
| `!thinking <level>` | Set thinking effort: `low`, `medium`, `high`, `max`, or `default` |

## Plan usage polling

When `PLAN_USAGE_ENABLED=true` (the default), the bridge reads `~/.claude/.credentials.json` to obtain an OAuth token and periodically queries Anthropic's usage API. This powers the usage percentage shown in `!status` responses. If the credentials file doesn't exist or the token is invalid, the feature silently degrades — no errors, just no usage data.

Set `PLAN_USAGE_ENABLED=false` if you don't want the bridge reading Claude CLI credentials.

## System prompt

The agent's personality and instructions are controlled by Claude Code's standard mechanisms, not by the bridge:

- **`CLAUDE.md`** in the working directory (standard Claude Code project instructions)
- **`CLAUDE_SYSTEM_PROMPT`** env var for a short inline prompt
- **`CLAUDE_SYSTEM_PROMPT_FILE`** env var pointing to a markdown file

If both `CLAUDE_SYSTEM_PROMPT` and `CLAUDE_SYSTEM_PROMPT_FILE` are set, the inline prompt takes precedence.

## Self-restart

The bridge supports self-restart with session continuity. From within a session, the agent can call:

```bash
./self-restart.sh <channelId> <sessionId>
```

This writes restart state, kills the bot process, and `run.sh` automatically rebuilds and resumes. Useful when the agent edits its own bridge code or configuration.

## Session logging

Human-readable session logs are written to `logs/`. Each session gets a log file with user messages, assistant responses, and tool use. Symlinks (`channel_XXXXXX.log`, `latest.log`) are maintained for easy tailing.
