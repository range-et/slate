#!/usr/bin/env bash
# scripts/start-dev.sh — one-shot dev loop for the slate VS Code extension.
#
# Usage:  ./scripts/start-dev.sh
# Then:   open VS Code on this repo and hit F5 to launch the Extension Host
#         against examples/ (or any slate/slate.json in your workspace).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="$REPO_ROOT/vscode-extension"

cd "$EXT_DIR"

if [ ! -d node_modules ]; then
    echo "▶ installing vscode-extension deps (first run)…"
    npm install
else
    echo "▶ node_modules present — skipping install"
fi

# Open VS Code on vscode-extension/ — that's where .vscode/launch.json lives,
# so F5 binds to the "Run Slate Extension" extensionHost config. Skipped if
# `code` CLI isn't installed (Cmd+Shift+P → "Shell Command: Install 'code'").
if command -v code >/dev/null 2>&1; then
    echo "▶ opening VS Code on vscode-extension/ (hit F5 to launch ext host)"
    code "$EXT_DIR"
else
    echo "⚠ 'code' CLI not on PATH — open $EXT_DIR in VS Code manually."
fi

cat <<'EOF'

────────────────────────────────────────────────────────────
  TS watch is starting. Leave this terminal running.

  In the VS Code window that just opened:
    1. press F5  → launches the Extension Development Host
    2. in the host window, open a slate/slate.json from
       examples/ (or run "Slate: Port Python Project…") to test.
────────────────────────────────────────────────────────────

EOF

exec npm run watch
