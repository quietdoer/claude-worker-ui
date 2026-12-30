#!/usr/bin/env bash
# Starts the bundled MCP server with whichever Node.js this machine has.
# GUI apps often launch without the user's shell PATH, so common install locations are checked too.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SERVER="$SCRIPT_DIR/../dist/server.mjs"
HOME=${HOME:-}

# Prints the highest-versioned executable among the given paths.
latest() {
  local found
  found=$(printf '%s\n' "$@" | sort -V | tail -n 1)
  [ -x "$found" ] && printf '%s\n' "$found"
}

find_node() {
  type -P node && return
  local candidate
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node"; do
    [ -x "$candidate" ] && printf '%s\n' "$candidate" && return
  done
  latest "$HOME"/.nvm/versions/node/*/bin/node && return
  latest "$HOME"/.fnm/node-versions/*/installation/bin/node && return
  latest "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node && return
  latest "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin/node
}

if ! NODE_BIN=$(find_node); then
  echo "claude-worker-ui: Node.js 20 or newer was not found. Install it from https://nodejs.org" >&2
  exit 127
fi
if [ ! -f "$SERVER" ]; then
  echo "claude-worker-ui: $SERVER is missing. Run: npm install && npm run build" >&2
  exit 1
fi

exec "$NODE_BIN" "$SERVER" "$@"
