#!/usr/bin/env bash
set -euo pipefail

# Check dependencies for discord-agent-bridges.
# Usage: ./check-deps.sh [bridge...]
#   bridge: claude, codex, gemini (check only specific bridges)
#   If no arguments given, checks all bridges found in packages/.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

ok=0
missing=0

check_cmd() {
  local name="$1"
  local context="${2:-}"
  if command -v "$name" >/dev/null 2>&1; then
    echo "  ok: $name"
    ((ok++))
  else
    echo "  MISSING: $name${context:+ ($context)}"
    ((missing++))
  fi
}

echo "=== Common dependencies ==="
check_cmd node
check_cmd npm

echo ""
echo "=== Optional dependencies ==="
check_cmd identify "ImageMagick — needed for image normalization/resizing"
check_cmd convert "ImageMagick — needed for image normalization/resizing"

# Determine which bridges to check
bridges=()
if [ $# -gt 0 ]; then
  bridges=("$@")
else
  # Auto-detect from packages/
  [ -d "$REPO_DIR/packages/claude-bridge" ] && bridges+=(claude)
  [ -d "$REPO_DIR/packages/codex-bridge" ] && bridges+=(codex)
  [ -d "$REPO_DIR/packages/gemini-bridge" ] && bridges+=(gemini)
fi

echo ""
echo "=== Agent CLIs ==="
for bridge in "${bridges[@]}"; do
  case "$bridge" in
    claude) check_cmd claude "needed for claude-bridge" ;;
    codex)  check_cmd codex "needed for codex-bridge" ;;
    gemini) check_cmd gemini "needed for gemini-bridge" ;;
    *)      echo "  unknown bridge: $bridge" ;;
  esac
done

echo ""
echo "--- $ok ok, $missing missing ---"
[ "$missing" -eq 0 ] || exit 1
