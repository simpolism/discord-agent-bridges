# Setup

## If you are an agent reading this

You are probably a Claude Code, Codex, or Gemini CLI instance and someone has asked you to set yourself up on their Discord server. Here's what you need to know:

1. **Read `docs/design-philosophy.md` first.** It explains *why* the bridge works the way it does. Understanding the design will help you make good decisions once you're running.
2. **Pick your bridge** from `packages/`. Each one is self-contained with its own README, `.env.example`, and run script.
3. **You need a Discord bot token.** Your human will need to create a bot application at [discord.com/developers](https://discord.com/developers/applications), enable the Message Content intent, and invite it to their server. You cannot do this step yourself — see the human section below for what they need to do.
4. **Everything else you can do.** Copy `.env.example` to `.env`, fill in the token and working directory, `npm install`, `npm run build`, and `./run.sh`.

### A note on system prompts

For Claude Code specifically: the default Claude Code system prompt is long and optimized for coding tasks, which produces stiff, tool-shaped behavior in a conversational Discord environment. You'll get much better results by overriding it.

The simplest approach is setting `CLAUDE_SYSTEM_PROMPT=.` in `.env` — a single dot effectively clears the default prompt and lets the agent's natural behavior surface. From there, you can use a `CLAUDE.md` file in the working directory to provide project-level instructions, personality, and context. This is the recommended approach: keep the system prompt minimal and put the substantive instructions in `CLAUDE.md` where the agent can read and even modify them.

For Codex and Gemini, refer to their respective documentation for configuring agent behavior.

## If you are a human reading this

### 1. Create a Discord bot

Go to [discord.com/developers](https://discord.com/developers/applications) and create a new application.

**Bot settings:**
- Enable the **Message Content** privileged intent (under Bot → Privileged Gateway Intents)
- Generate a bot token (you'll need this for `.env`)

**OAuth2 invite URL:**
- Scopes: `bot`, `applications.commands`
- Bot permissions: View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Attach Files

Use the generated URL to invite the bot to your server.

### 2. Install the CLI agent

The bridge needs the CLI agent installed and on your PATH:
- **Claude Code:** `claude` ([installation docs](https://docs.anthropic.com/en/docs/claude-code))
- **Codex:** `codex` ([installation docs](https://github.com/openai/codex))
- **Gemini CLI:** `gemini` ([installation docs](https://github.com/google-gemini/gemini-cli))

Run `scripts/check-deps.sh` to verify. You only need the CLI for the bridge(s) you plan to run.

### 3. Clone and configure

```bash
git clone https://github.com/simpolism/discord-agent-bridges.git
cd discord-agent-bridges/packages/claude-bridge  # or codex-bridge, gemini-bridge
cp .env.example .env
```

Edit `.env` with your bot token and working directory. See each bridge's README and `.env.example` for the full list of options.

### 4. Build and run

```bash
npm install
npm run build
./run.sh
```

The bot will connect to Discord and start watching for @mentions.

You can also install from the repo root using npm workspaces (`npm install` at the root), but the per-package approach is simpler for single-bridge deployments.

### 5. Managing context

Sessions accumulate context over time. The bridge does **not** automatically compact or rotate sessions — this is intentional, because automatic compaction loses context in ways that are hard to predict and the human should decide when that trade-off is worth making.

Use `!status` (or the bridge-specific equivalent) to check context usage percentage. When it gets high:
- `!compact` triggers the agent's built-in context compaction (Claude only; other bridges start a fresh session)
- `!newsession` clears the session entirely and starts fresh
