#!/usr/bin/env bash
# Self-restart: writes restart state and kills the bot process cleanly.
# Usage: ./discord-bridge/self-restart.sh <channelId> <sessionId>
# Called by Claude from within a session to trigger a restart with continuity.

BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
CHANNEL_ID="$1"
SESSION_ID="$2"
PID_FILE="$BRIDGE_DIR/bot.pid"

if [ -z "$CHANNEL_ID" ] || [ -z "$SESSION_ID" ]; then
  echo "Usage: $0 <channelId> <sessionId>"
  exit 1
fi

# Write restart state
cat > "$BRIDGE_DIR/.restart-pending.json" << EOF
{"channelId":"$CHANNEL_ID","sessionId":"$SESSION_ID","messageId":"self"}
EOF

echo "Restart state saved. Killing bot process..."

if [ ! -f "$PID_FILE" ]; then
  echo "Could not find bot PID file: $PID_FILE"
  exit 1
fi

BOT_PID="$(cat "$PID_FILE")"
if ! [[ "$BOT_PID" =~ ^[0-9]+$ ]]; then
  echo "Invalid bot PID: $BOT_PID"
  exit 1
fi

CMDLINE="$(ps -p "$BOT_PID" -o args= 2>/dev/null)"
case "$CMDLINE" in
  *"$BRIDGE_DIR/dist/index.js"*)
    kill "$BOT_PID"
    ;;
  *)
    echo "Refusing to kill unexpected process for PID $BOT_PID"
    exit 1
    ;;
esac
