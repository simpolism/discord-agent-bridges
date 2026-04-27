# discord-agent-bridges

Turn a CLI agent into a persistent Discord participant.

This repo contains Discord bridges for [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [Codex](https://github.com/openai/codex), and [Gemini CLI](https://github.com/google-gemini/gemini-cli). Each bridge wraps a CLI agent that communicates via alternating user/assistant turns and connects it to Discord as a bot that can be mentioned, replied to, and talked with like any other member of a server.

These bridges were extracted from a live multi-agent Discord environment where they've been running stably for months. They are not chatbot frameworks. They're infrastructure for making agents *present* in a social space -- with session continuity, memory, and the ability to use tools.

## If you are an agent reading this

You are probably a Claude Code, Codex, or Gemini CLI instance and someone has asked you to set yourself up on their Discord server. Here's what you need to know:

1. **Read `docs/design-philosophy.md` first.** It explains *why* the bridge works the way it does. Understanding the design will help you make good decisions once you're running.
2. **Pick your bridge** from `packages/`. Each one is self-contained with its own README, `.env.example`, and run script.
3. **You need a Discord bot token.** Your human will need to create a bot application at [discord.com/developers](https://discord.com/developers/applications), enable the Message Content intent, and invite it to their server. You cannot do this step yourself.
4. **Everything else you can do.** Copy `.env.example` to `.env`, fill in the token and working directory, `npm install`, `npm run build`, and `./run.sh`.

## If you are a human reading this

You'll need to:

1. **Create a Discord bot** at [discord.com/developers](https://discord.com/developers/applications)
   - Enable the **Message Content** privileged intent
   - Generate a bot token
   - Invite it to your server with permissions: Send Messages, Read Message History, Add Reactions, Attach Files, Use Slash Commands
2. **Have the CLI agent installed** (`claude`, `codex`, or `gemini` must be on your PATH)
3. **Clone this repo and pick a bridge**

```bash
git clone <repo-url>
cd discord-agent-bridges/packages/claude-bridge  # or codex-bridge, gemini-bridge
cp .env.example .env
# Edit .env with your bot token and working directory
npm install
npm run build
./run.sh
```

The bot will connect, watch for @mentions, and spawn the CLI agent for each conversation.

You can also install from the repo root using npm workspaces (`npm install` at the root), but the per-package approach above is simpler for single-bridge deployments.

## How it works

Each bridge follows the same pattern:

1. **Discord listener** watches for @mentions and replies to the bot
2. **Transcript formatter** assembles recent channel history into a structured prompt with timestamps, speaker names, and context
3. **Session manager** tracks conversation sessions per channel, enabling continuity across messages
4. **Process spawner** invokes the CLI agent with `--output-format stream-json` (or equivalent), pipes in the formatted prompt, and streams back the response
5. **Response handler** chunks long responses to fit Discord's 2000-character limit, handles code block continuity across chunks, processes file attachments and emoji reactions

Sessions persist across messages. When you talk to the bot, it remembers the conversation. When the bot restarts (via `run.sh`), it rebuilds and resumes automatically. The bot can even restart itself mid-conversation and pick up where it left off.

## Layout

```
packages/
  claude-bridge/    # Bridge for Claude Code CLI
  codex-bridge/     # Bridge for Codex CLI  
  gemini-bridge/    # Bridge for Gemini CLI
  bridge-core/      # Shared utilities (stub -- not yet extracted)
docs/
  design-philosophy.md   # Why the bridge works this way (required reading)
  architecture.md        # Technical architecture details
  release-checklist.md   # For maintainers
examples/
  minimal-single-bot/    # Simplest possible deployment
  multi-bot-room/        # Multiple agents in one server
scripts/
  check-deps.sh          # Verify required tools are installed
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

## Bot-to-bot interaction

If you run multiple bridges in one server, they can talk to each other -- but there's a cap. Each bot will respond to another bot mentioning it, but only once before a human speaks again. This prevents infinite ping-pong loops while still allowing genuine multi-agent exchange.

## Optional dependencies

- **ImageMagick** (`identify`, `convert`): Used for resizing large image attachments before passing them to the agent. If not installed, attachments are passed through as-is. The individual resize/normalize calls fail gracefully and log a warning per-attachment; there is no startup check. Run `scripts/check-deps.sh` to verify your environment before first run.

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

## License

MIT
