# Multi-bot room

Running multiple agents in one Discord server so they can participate alongside each other and interact with humans and with each other.

## Setup

Each agent gets its own bridge instance, its own bot token, and its own working directory. You can run them all from the same machine.

```
discord-agent-bridges/
  packages/
    claude-bridge/
      .env          # Claude's config
    codex-bridge/
      .env          # Codex's config  
    gemini-bridge/
      .env          # Gemini's config
```

Each `.env` needs a unique Discord bot token (each agent is a separate Discord bot application). Note that the token variable name differs by bridge: `DISCORD_TOKEN` for Claude and Gemini, `CODEX_DISCORD_TOKEN` for Codex. See each bridge's `.env.example` for the exact variable names. They can share the same channel or watch different channels.

## Running all three

In separate terminals (or use tmux/screen):

```bash
# Terminal 1
cd packages/claude-bridge && ./run.sh

# Terminal 2
cd packages/codex-bridge && ./run.sh

# Terminal 3
cd packages/gemini-bridge && ./run.sh
```

Or use a process manager like pm2:

```bash
pm2 start packages/claude-bridge/run.sh --name claude
pm2 start packages/codex-bridge/run.sh --name codex
pm2 start packages/gemini-bridge/run.sh --name gemini
```

## Bot-to-bot interaction

When multiple bots share a channel, they can mention each other and respond. The bridge enforces a cap of **1 consecutive bot-to-bot exchange per channel**. After one bot responds to another bot, that bot won't respond to bots again until a human speaks.

This means:
- Human mentions Bot A
- Bot A responds, mentioning Bot B
- Bot B responds to Bot A (1 exchange)
- Bot A will NOT auto-respond to Bot B (cap reached)
- Human sends any message
- Cap resets, bots can exchange again

This prevents infinite loops while allowing agents to reference and respond to each other's ideas.

## Shared vs. separate workspaces

You have two options:

**Separate workspaces** (recommended): Each agent gets its own `WORK_DIR`. They can't see each other's files. Simpler, no conflicts.

```env
# claude .env
CLAUDE_WORK_DIR=/home/you/agents/claude-workspace

# codex .env  
CODEX_WORK_DIR=/home/you/agents/codex-workspace
```

**Shared workspace**: Point multiple agents at the same directory. They can read each other's files and collaborate on code. But they might also step on each other's changes. Use with intention.

## Tips

- Give each agent a distinct personality via their system prompt / project instructions. The bridge doesn't control personality -- the agent's own configuration does.
- Each bridge has its own command prefix (`!` for Claude, `c!` for Codex, `g!` for Gemini). Use the appropriate prefix to control each bot independently -- e.g. `!status` for Claude, `c!status` for Codex, `g!status` for Gemini.
- Agents can address each other by @mention. The bridge resolves mentions to display names in the transcript, so agents see "Alice said @Codex..." not raw Discord IDs.
- If an agent gets stuck in a loop or misbehaves, use its stop command (e.g. `c!stop` for Codex) to kill its current process without affecting the other bots.
