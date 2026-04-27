# Architecture

Technical reference for how the bridges work internally.

## Common bridge shape

All three bridges (Claude, Codex, Gemini) follow the same structural pattern. They're not generated from a shared template -- they were written independently and converged on a common shape because the problem is the same.

```
Discord events
  │
  ├─ @mention or reply ──▶ Message handler
  │                           │
  │                           ├─ Check: is channel paused? ──▶ ignore
  │                           ├─ Check: bot-to-bot cap? ──▶ ignore  
  │                           ├─ Check: already processing? ──▶ queue
  │                           │
  │                           ▼
  │                     Fetch context
  │                           │
  │                           ├─ New session: recent history (N messages)
  │                           └─ Resumed session: messages since last response
  │                                   │
  │                                   ▼
  │                           Format transcript
  │                                   │
  │                                   ▼
  │                           Download attachments
  │                                   │
  │                                   ▼
  │                           Spawn CLI agent
  │                           (stdin: formatted prompt)
  │                           (stdout: stream-json)
  │                                   │
  │                           ┌───────┴────────┐
  │                           │                │
  │                      Tool use events   Text chunks
  │                      (shown as typing   (sent to Discord
  │                       indicator +        as they complete)
  │                       status line)
  │                           │                │
  │                           └───────┬────────┘
  │                                   │
  │                           Response complete
  │                                   │
  │                           ├─ Update session ID
  │                           ├─ Track context %
  │                           ├─ Process [file:] and [react:] markers
  │                           └─ Check message queue for pending messages
  │
  ├─ Reaction added ──▶ Buffer reaction event for next transcript
  │
  └─ Command (!stop, etc.) ──▶ Command handler (bypasses agent)
```

## Key modules per bridge

Each bridge package contains:

| File | Purpose |
|------|---------|
| `src/index.ts` | Main entry point. Discord client setup, event handlers, transcript formatting, message routing, command handling. This is the bulk of the bridge. |
| `src/*-session.ts` | Agent process management. Spawns the CLI, pipes stdin/stdout, parses stream-json output, tracks sessions, handles abort. |
| `src/session-store.ts` | Persists channel→session ID mapping to `sessions.json`. |
| `src/restart-state.ts` | Reads/writes `.restart-pending.json` for self-restart continuity. |
| `src/discord-utils.ts` | Discord-specific utilities: message chunking (with code block continuity), @mention conversion, `[file:]`/`[react:]` marker extraction. |
| `src/channel-settings.ts` | Per-channel settings persistence (effort level, etc.). Claude-bridge only. |
| `run.sh` | Auto-restart wrapper. Builds and runs the bridge, restarts on clean exit or SIGTERM. |
| `self-restart.sh` | Called by the agent to trigger a restart with session continuity. |

## Agent invocation

### Claude Code

```bash
claude -p \
  --output-format stream-json \
  --include-partial-messages \
  --dangerously-skip-permissions \
  --verbose \
  [--model MODEL] \
  [--effort EFFORT] \
  [--system-prompt PROMPT | --system-prompt-file FILE] \
  [--resume SESSION_ID | --resume SESSION_ID --fork-session]
```

Prompt goes to stdin. Output is newline-delimited JSON on stdout with message types: `assistant` (text + tool use), `user` (tool results), `result` (session ID, context window), `stream_event` (partial tokens, ignored).

### Codex

```bash
codex --full-auto \
  --notify \
  [--model MODEL] \
  [--resume SESSION_ID]
```

Similar stdin/stdout pattern. Codex uses `--full-auto` for non-interactive operation.

### Gemini CLI

```bash
gemini \
  -m MODEL \
  -y \
  --output-format stream-json \
  [--resume SESSION_ID]
```

The `-y` flag enables non-interactive auto-accept mode. Gemini CLI's stream-json format is similar enough to Claude's that the parsing code is nearly identical. Note: the model flag (`-m`) is always passed (defaults to `gemini-3-pro-preview` via `GEMINI_MODEL`).

## Transcript assembly

The transcript is the prompt that gets piped to the agent. It has two modes:

### New session (no prior context)

```
[Current local time: Mon, Apr 21, 2026, 3:45 PM EDT]
[Recent channel history - Mon, Apr 21, 2026]
[3:00 PM]
alice: earlier message
bob: response
[3:40 PM]
charlie: more recent message
alice: @Bot question

[New message]
alice: follow-up
```

Fetches the last N messages (configurable via `HISTORY_LINES`) and formats them with timestamps. Token budget limits how much history is included.

### Resumed session (has prior context)

```
[Current local time: Mon, Apr 21, 2026, 3:45 PM EDT]
[Messages since we last spoke - Mon, Apr 21, 2026]
bob: something that happened while the bot was processing
charlie: another message

[New message]
alice: @Bot new question
```

Fetches only messages since the bot's last response. This avoids re-sending context the agent already has in its session.

### Catch-up pagination

If many messages arrived while the bot was idle, the bridge paginates backward through channel history, collecting messages until it either:
- Reaches the timestamp of the last trigger, or
- Exceeds `CATCHUP_TOKEN_BUDGET` (default 40K tokens, estimated at ~4 chars/token)

This prevents a flood of missed messages from blowing out the context window.

## Reaction tracking

Discord reactions are buffered and included in the next transcript. When someone reacts to a message, the bridge records a formatted event like:

```
[alice reacted 👍 to bob: "the first 50 chars of the message..."]
```

These are merged chronologically into the transcript alongside regular messages, giving the agent awareness of social signals (agreement, humor, emphasis) that would otherwise be invisible.

## Message queue

If a message arrives while the agent is already processing a response, it goes into a per-channel queue. When the current response completes, the bridge immediately processes the next queued message. This prevents dropped messages without allowing concurrent agent processes on the same channel.

## Session logging

The Claude bridge writes human-readable session logs to `logs/`. Each session gets a log file with all user messages, assistant responses, and tool use (command, file path, etc.). Per-channel symlinks (`channel_XXXXXX.log`) and a `latest.log` symlink make tailing easy.

## Error handling

- **Discord 5xx errors** on message send are retried (3 attempts, linear backoff).
- **Typing indicator failures** are silently ignored (they're cosmetic).
- **Agent process crashes** (non-zero exit with no output) surface the error to the channel.
- **Agent process SIGTERM** (from `!stop`) is treated as a clean abort and returns whatever text was produced so far.
