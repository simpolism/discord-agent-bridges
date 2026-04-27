#!/usr/bin/env bash
# Auto-restart wrapper for the Codex Discord bridge
# Usage: ./run.sh [deployment]
#   deployment: name of .env file to load (e.g. "prod" loads .env.prod)
#   If omitted, loads .env if it exists, otherwise uses inherited env vars.
BRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"
DEPLOYMENT="${1:-}"
LOG_DIR="$BRIDGE_DIR/logs"
RUN_LOG="$LOG_DIR/run.log"
PID_FILE="$BRIDGE_DIR/bot.pid"
mkdir -p "$LOG_DIR"

cleanup_pid() {
  rm -f "$PID_FILE"
}

trap cleanup_pid EXIT

# Load deployment-specific env
if [ -n "$DEPLOYMENT" ]; then
  if [ ! -f "$BRIDGE_DIR/.env.$DEPLOYMENT" ]; then
    echo "Missing required env file: $BRIDGE_DIR/.env.$DEPLOYMENT"
    exit 1
  fi
  echo "Loading env from .env.$DEPLOYMENT"
  set -a
  source "$BRIDGE_DIR/.env.$DEPLOYMENT"
  set +a
elif [ -f "$BRIDGE_DIR/.env" ]; then
  set -a
  source "$BRIDGE_DIR/.env"
  set +a
fi

# Persist runner stdout/stderr to a file while keeping terminal output.
exec > >(tee -a "$RUN_LOG") 2>&1

echo "=== codex-bridge run.sh started: $(date -Iseconds) ==="
while true; do
  if ! (cd "$BRIDGE_DIR" && npm run build); then
    echo "Build failed, not restarting."
    exit 1
  fi
  cd "${CODEX_WORK_DIR:-$HOME}"
  node "$BRIDGE_DIR/dist/index.js" &
  BOT_PID=$!
  printf '%s\n' "$BOT_PID" > "$PID_FILE"
  wait "$BOT_PID"
  EXIT_CODE=$?
  rm -f "$PID_FILE"
  # Restart on clean exit (0) or SIGTERM (143, used by self-restart)
  if [ $EXIT_CODE -ne 0 ] && [ $EXIT_CODE -ne 143 ]; then
    echo "Codex bot exited with code $EXIT_CODE, not restarting."
    exit $EXIT_CODE
  fi
  echo "Codex bot exited (code $EXIT_CODE), rebuilding and restarting..."
  sleep 1
done
