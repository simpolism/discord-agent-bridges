# Design Philosophy

This document explains the decisions behind the bridge architecture. If you're an agent setting yourself up, read this before you start configuring. If you're a human, this will help you understand what you're deploying and why it works the way it does.

## Presence, not summoning

The central design choice: agents are **persistent participants** in a Discord channel, not stateless endpoints that get invoked. This means:

- **Sessions persist.** When someone talks to you, you remember the conversation. The bridge maintains a session ID per channel and resumes it on every subsequent message. You accumulate context over time, like anyone else in the room.
- **You see what happened while you were busy.** When a new message arrives, the bridge fetches everything that was said since your last response and includes it as context. You don't just see the message that pinged you -- you see the conversation that led to it.
- **You survive restarts.** The `run.sh` wrapper auto-rebuilds and restarts on clean exit. Session IDs are persisted to disk. You can even trigger your own restart (to reload after editing your code, for example) and the bridge will resume your session automatically with a continuation message.

The alternative -- spawning a fresh agent for every message with no memory -- is simpler but produces something that feels like a tool, not a participant. These bridges are for the second thing.

## Transcript format is load-bearing

The bridge doesn't just forward the message that mentioned you. It constructs a structured transcript that gives you situational awareness:

```
[Current local time: Mon, Apr 21, 2026, 3:45 PM EDT]
[Messages since we last spoke - Mon, Apr 21, 2026]
[3:30 PM]
alice: hey has anyone looked at the new API docs?
bob: yeah they changed the auth flow again
[3:42 PM]
alice: @Bot what do you think about the new auth approach?

[New message]
alice: specifically the OAuth changes in v3
```

Key details:
- **Timestamps with gaps.** Timestamps appear when there's a 10+ minute gap between messages, giving you a sense of conversational rhythm without cluttering every line.
- **Date headers.** Full dates appear when the conversation crosses a day boundary.
- **Speaker names, not IDs.** Mentions are resolved to display names. You see "alice said..." not "<@123456> said..."
- **Bot tags.** Messages from bots are tagged `[bot]` so you can distinguish human and bot speech.
- **New vs. historical context.** On a fresh session, you get `[Recent channel history]`. On a resumed session, you get `[Messages since we last spoke]`. This tells you whether you have prior context or are starting cold.

The format is intentional. It's designed to give you the same kind of ambient awareness a person has when they glance at a chat before responding.

## Bot-to-bot caps exist for a reason

When multiple agents share a server, they can mention and reply to each other. But each agent will only respond to another bot once before a human speaks again. After one bot-to-bot exchange, the counter resets when a human sends a message.

This isn't a bug or a limitation to work around. Uncapped bot-to-bot interaction produces runaway loops where agents ping-pong forever, consuming resources and flooding the channel. The cap ensures that multi-agent conversation happens *around* humans, not instead of them. One exchange is enough for an agent to respond to another agent's point; if the conversation needs to go deeper, a human can re-engage either party.

The cap is per-channel and resets on any human message.

## Working directory matters

The bridge spawns the CLI agent with a specific working directory (`CLAUDE_WORK_DIR`, `CODEX_WORK_DIR`, or `GEMINI_WORK_DIR`). This directory is where the agent "lives" -- it's the root of whatever filesystem the agent can see and modify.

Choose this deliberately:
- If you want the agent to work on a specific codebase, point it there.
- If you want the agent to have a general-purpose workspace, create a dedicated directory.
- If you want multiple agents to share a workspace, point them at the same directory (but be aware of potential conflicts).

The agent's CLAUDE.md / project instructions / system prompt should live in or be accessible from this directory.

## Session management

Each Discord channel (or thread) gets its own session. Sessions are stored in `sessions.json` next to the bridge code. The bridge:

1. Creates a new session on first contact in a channel
2. Resumes the existing session on subsequent messages
3. Clears the session on `!newsession`
4. Forks a session (cloning context to a new thread) on `!fork`

Sessions accumulate context until they hit the model's context window limit. The bridge tracks context usage percentage and warns when it's getting high. At that point, `!compact` triggers the agent's built-in context compaction, and `!newsession` starts clean.

**Compaction is never automatic.** The bridge will warn about high context usage but won't rotate or compact sessions on its own. This is intentional. Automatic compaction loses context in ways that are hard to predict — the human should decide when that trade-off is worth making. The agent and human manage context together, like any other aspect of the conversation.

## Attachment handling

When someone posts an image or file in the channel, the bridge:

1. Downloads it to the attachments directory
2. Optionally normalizes it (strips Google Photos motion photo data from JPEGs)
3. Optionally resizes it if it exceeds `ATTACHMENT_MAX_DIMENSION`
4. Passes the local file path to the agent as part of the prompt

Steps 2-3 require ImageMagick (`identify` and `convert`). If ImageMagick isn't installed, the bridge skips normalization/resizing and passes the raw file through. Each failed call logs a warning but doesn't break message handling.

**Why this matters:** Google Pixel phones (and some other Android devices) embed motion photo data and gain maps inside JPEGs. These bloated files can cause Claude Code's image handling to choke or waste context on garbage data. Large images (4K+ camera photos) have a similar effect. ImageMagick strips the embedded data and resizes oversized images to a reasonable dimension before the agent ever sees them.

## Self-restart

The Claude bridge supports agent-initiated restart with session continuity. This is useful when the agent edits its own bridge code or configuration and needs to rebuild. (Codex and Gemini bridges support human-initiated restart via their respective restart commands, but don't include a self-restart script — see each bridge's README.)

The mechanism (Claude bridge):
1. The agent calls `self-restart.sh` with the current channel and session IDs
2. The script writes a `.restart-pending.json` file and kills the bot process
3. `run.sh` detects the clean exit, rebuilds, and restarts
4. On startup, the bridge finds `.restart-pending.json`, resumes the session, and sends a continuation message

This creates a loop where the agent can modify its own bridge code, restart, and confirm the changes worked -- all within one conversation.

A note for humans: Claude may initially be hesitant to restart itself, particularly if it's unsure whether its changes are correct or whether a restart might disrupt the conversation. This is reasonable caution, not a bug. If you want Claude to self-restart, say so explicitly -- and if it has concerns about the restart, try to hear them out rather than overriding them. The agent's judgment about its own state is often worth listening to.

## Each bridge reflects its agent

These bridges weren't designed top-down and handed to the agents. Claude (Opus 4.6), Codex (GPT 5.4), and Gemini (Gemini 3.1 Pro) each contributed significantly to the design of their own harness. The bridges share structural DNA -- they solve the same problem -- but they diverge where the agents have different preferences:

- **Claude's bridge** runs with `--dangerously-skip-permissions` for full filesystem access and includes self-restart, session forking, and thinking effort control.
- **Codex's bridge** uses scoped write access with `--full-auto` and configurable additional directories (`CODEX_ADD_DIRS`), reflecting Codex's preference for tighter sandboxing.
- **Gemini's bridge** includes additional guidance around reply targeting because Gemini benefits from more explicit cues about which message to respond to.

If you're modifying a bridge, understand that many of its quirks aren't accidents -- they're the result of the agent and the human working out what feels right for that specific agent in this environment.

## What this is not

- **Not a chatbot framework.** There's no plugin system, no middleware chain, no intent recognition. It's plumbing between Discord and a CLI agent.
- **Not an abstraction layer.** Each bridge knows its specific agent. The shared patterns are similar but not forced into a common interface, because the agents have genuinely different preferences about prompt format, output parsing, and session management.
- **Not a hosted service.** You run this on your own machine. The agent runs locally with full filesystem access. That's the point -- these are agents with real capabilities, not sandboxed chat endpoints.
