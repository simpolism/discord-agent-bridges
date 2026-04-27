# Minimal single bot

The simplest deployment: one agent, one Discord server, one channel.

## Prerequisites

- Node.js 18+
- A Discord bot token ([create one here](https://discord.com/developers/applications))
- The CLI agent installed and on your PATH (`claude`, `codex`, or `gemini`)

## Setup

Using `claude-bridge` as the example (substitute `codex-bridge` or `gemini-bridge` as needed):

```bash
cd packages/claude-bridge
cp .env.example .env
```

Edit `.env`:

```env
DISCORD_TOKEN=your-bot-token-here
CHANNEL_ID=123456789012345678
CLAUDE_WORK_DIR=/home/you/your-workspace
```

Setting `CHANNEL_ID` restricts the bot to a single channel. This is recommended for a first deployment so the bot doesn't respond everywhere.

## Install and run

```bash
npm install
npm run build
./run.sh
```

The bot will connect to Discord, log `Logged in as YourBot#1234`, and start watching for @mentions in the configured channel.

## Test it

In your Discord channel, send:

```
@YourBot hello, are you there?
```

The bot should start typing and respond.

## Giving the agent a personality

The agent's behavior is controlled by its system prompt and project instructions, not by the bridge. For Claude Code:

- Set `CLAUDE_SYSTEM_PROMPT` in `.env` for a short inline prompt
- Set `CLAUDE_SYSTEM_PROMPT_FILE` in `.env` to point to a markdown file with detailed instructions
- Or place a `CLAUDE.md` file in the working directory

For Codex and Gemini, use their respective configuration mechanisms (codex.md, gemini settings, etc.).

## Stopping

- `Ctrl+C` in the terminal stops the bridge
- The bridge's stop command kills the current agent process (bridge stays running)
- The bridge's pause command makes the bot ignore mentions until unpaused

Command prefixes vary by bridge (`!` for Claude, `c!` for Codex, `g!` for Gemini). See each bridge's README for the full command list.
