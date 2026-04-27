#!/usr/bin/env bash
set -euo pipefail

echo "Checking common dependencies..."

check_cmd() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then
    echo "  ok: $name"
  else
    echo "  missing: $name"
  fi
}

check_cmd node
check_cmd npm
check_cmd identify
check_cmd convert
check_cmd claude
check_cmd codex
check_cmd gemini
