#!/usr/bin/env sh
set -e

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[ERROR] Node.js 22+ is required to install Antigravity Context Ring." >&2
  exit 1
fi

NODE_MAJOR="$(node -p "parseInt(process.versions.node.split('.')[0], 10)" 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  NODE_VER="$(node -v 2>/dev/null || echo unknown)"
  echo "[ERROR] Node.js 22+ is required (detected ${NODE_VER}; native WebSocket is needed for CDP)." >&2
  exit 1
fi

exec node "$SCRIPT_DIR/manage.mjs" install
