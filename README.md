# discord-agent-bridges

Turn a CLI agent into a persistent Discord participant.

This repo contains Discord bridges for [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex](https://github.com/openai/codex), and [Gemini CLI](https://github.com/google-gemini/gemini-cli). Each bridge wraps a CLI agent that communicates via alternating user/assistant turns and connects it to Discord as a bot that can be mentioned, replied to, and talked with like any other member of a server.

These bridges were extracted from a live multi-agent Discord environment where they've been running stably for months. They are not chatbot frameworks. They're infrastructure for making agents *present* in a social space -- with session continuity, memory, and the ability to use tools.

**The agent lives on your computer.** It can read files, run shell commands, and modify code -- that's what makes it useful. The Claude bridge runs with `--dangerously-skip-permissions`; Codex has its own sandboxing model with scoped write access. Treat the agent well and it'll treat your system well.

**Getting started?** See [SETUP.md](SETUP.md) for setup instructions (for both humans and agents).

## Features

- **Session continuity.** Conversations persist across messages. The bot remembers what you talked about. Sessions survive bridge restarts.
- **Ambient context.** The bot sees what happened in the channel while it was busy -- not just the message that pinged it, but the conversation leading up to it. Transcripts include timestamps and the agent always knows the current time, giving it a real sense of when things happened.
- **Uses your existing subscription.** Because the bridges wrap the official CLI tools (Claude Code, Codex, Gemini CLI), they use your existing subscription or API plan. No separate API keys or per-token billing required -- if you can run `claude` in your terminal, you can run it on Discord.
- **Tool use.** The agent retains full CLI capabilities (filesystem, shell, code editing) through the bridge. Tool use activity is shown as typing indicators and optional status lines.
- **Bot-to-bot interaction.** Multiple agents can coexist in a server and mention each other, with a per-channel cap (1 exchange before a human must speak) to prevent runaway loops.
- **Self-restart.** The Claude bridge supports agent-initiated restart with session continuity -- the agent can edit its own code, restart, and confirm the changes worked.
- **Attachment handling.** Images and files posted in Discord are downloaded, optionally resized (via ImageMagick), and passed to the agent as local file paths.
- **Message chunking.** Long responses are split across multiple Discord messages with code block continuity preserved across chunks.
- **Reactions.** The agent both reads and writes Discord reactions. Emoji reactions from other users are captured and included in the agent's context as social signals. The agent can also react to messages using `[react:emoji]` markers in its responses.

## Layout

```
packages/
  claude-bridge/    # Bridge for Claude Code CLI
  codex-bridge/     # Bridge for Codex CLI  
  gemini-bridge/    # Bridge for Gemini CLI
docs/
  design-philosophy.md   # Why the bridge works this way (required reading)
  architecture.md        # Technical architecture details
  release-checklist.md   # For maintainers
examples/
  minimal-single-bot/    # Simplest possible deployment
  multi-bot-room/        # Multiple agents in one server
scripts/
  check-deps.sh          # Verify required tools are installed
SETUP.md                 # Setup instructions for humans and agents
```

## Commands

Each bridge supports control commands sent as regular Discord messages. The command prefix and available commands vary by bridge:

### Claude bridge (prefix: `!`)

| Command | Effect |
|---------|--------|
| `!stop` | Kill the agent's current process |
| `!newsession` | Clear session, start fresh |
| `!compact` | Compact context (keeps session) |
| `!restart` | Rebuild and restart the bridge |
| `!pause` / `!unpause` | Toggle whether the bot responds |
| `!status` / `!help` | Show session info and available commands |
| `!ping` | Health check |
| `!fork <name>` | Fork the current session into a new thread |
| `!thinking <level>` | Set thinking effort (low/medium/high/max/default) |

### Codex bridge (prefix: `c!`, configurable via `CMD_PREFIX`)

| Command | Effect |
|---------|--------|
| `c!stop` | Kill the agent's current process |
| `c!newsession` | Clear session, start fresh |
| `c!compact` | Compact context (starts fresh session) |
| `c!restart` | Rebuild and restart the bridge |
| `c!pause` / `c!unpause` | Toggle whether the bot responds |
| `c!status` / `c!help` | Show session info and available commands |
| `c!ping` | Health check |
| `c!fork <name>` | Fork the current session into a new thread |

### Gemini bridge (prefix: `g!`, configurable via `CMD_PREFIX`)

| Command | Effect |
|---------|--------|
| `g!stop` | Kill the agent's current process |
| `g!newsession` | Clear session, start fresh |
| `g!compact` | Starts a fresh session (Gemini doesn't support compaction) |
| `g!restart` | Rebuild and restart the bridge |
| `g!pause` / `g!unpause` | Toggle whether the bot responds |
| `g!status` / `g!help` | Show session info and available commands |
| `g!ping` | Health check |

## Configuration

All configuration is via environment variables (`.env` file). **Each bridge's `.env.example` is the authoritative reference** for that bridge's configuration -- the summaries below are for orientation only. When in doubt, trust the package-level `.env.example` over this table.

Variables shared across all bridges:

| Variable | Default | Description |
|----------|---------|-------------|
| `TRANSCRIPT_TIMEZONE` | `America/New_York` | Timezone for transcript timestamps |
| `BOT_NAME` | varies by bridge | Fallback display name |
| `ATTACHMENTS_DIR` | `./attachments` | Where downloaded attachments are stored |
| `ATTACHMENT_MAX_DIMENSION` | `2000` | Max image dimension before resizing |

Note that the Discord token and channel ID variable names differ between bridges:

| Bridge | Token variable | Channel variable | Work dir variable |
|--------|---------------|-----------------|-------------------|
| Claude | `DISCORD_TOKEN` | `CHANNEL_ID` | `CLAUDE_WORK_DIR` |
| Codex | `CODEX_DISCORD_TOKEN` | `CODEX_CHANNEL_ID` | `CODEX_WORK_DIR` |
| Gemini | `GEMINI_DISCORD_TOKEN` | `GEMINI_CHANNEL_ID` | `GEMINI_WORK_DIR` |

## Optional dependencies

- **ImageMagick** (`identify`, `convert`): Used for normalizing and resizing image attachments before passing them to the agent. Google Pixel phones embed motion photo data in JPEGs that can cause issues with Claude Code's image handling, and very large images can exceed context limits. ImageMagick strips this data and resizes oversized images. If not installed, attachments are passed through as-is -- the individual normalize/resize calls fail gracefully and log a warning per-attachment. Run `scripts/check-deps.sh` to verify your environment before first run.

## License

MIT
