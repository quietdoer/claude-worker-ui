#!/bin/bash
# Run one Claude Code worker on the logged-in Claude subscription.
# Usage: claude-worker.sh <workdir> <task-file> [session-id-to-resume]
# Env: CLAUDE_WORKER_MODEL (default opus, the latest Opus), CLAUDE_WORKER_EFFORT (default high),
#      CLAUDE_WORKER_TOOLS (extra allowed tools),
#      CLAUDE_WORKER_STREAM (default 1; 0 hides live progress lines),
#      CLAUDE_WORKER_RUNS_DIR (default ~/.gemini/config/claude-worker-runs),
#      CLAUDE_BIN (default: claude on PATH, then the usual install locations)
set -euo pipefail
[ $# -ge 2 ] || { sed -n 2,8p "$0" >&2; exit 2; }

find_claude() {
  type -P claude && return
  local candidate
  for candidate in "$HOME/.local/bin/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
    [ -x "$candidate" ] && printf '%s\n' "$candidate" && return
  done
  return 1
}

claude_bin=${CLAUDE_BIN:-}
if [ -z "$claude_bin" ] && ! claude_bin=$(find_claude); then
  echo "claude-worker: the Claude Code CLI was not found on PATH or in ~/.local/bin, /opt/homebrew/bin" \
    "or /usr/local/bin. Install it, or set CLAUDE_BIN to its full path." >&2
  exit 127
fi

script_dir=$(cd "$(dirname "$0")" && pwd)
task=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
[ -s "$task" ] || { echo "task file missing or empty: $2" >&2; exit 2; }
cd "$1"
# This would override --effort.
unset CLAUDE_CODE_EFFORT_LEVEL
# An API key in the environment would bill the API instead of the subscription.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
model=${CLAUDE_WORKER_MODEL:-opus}
effort=${CLAUDE_WORKER_EFFORT:-high}
args=(-p --model "$model" --effort "$effort" --permission-mode acceptEdits
      --strict-mcp-config --output-format stream-json --verbose)
[ -n "${CLAUDE_WORKER_TOOLS:-}" ] && args+=(--allowedTools "$CLAUDE_WORKER_TOOLS")
[ -n "${3:-}" ] && args+=(--resume "$3")
# exec: signals sent to this process must reach the Python supervisor, not a waiting shell.
exec python3 -u "$script_dir/stream-processor.py" \
  --workdir "$PWD" --task-file "$task" --model "$model" --effort "$effort" \
  --resumed-from "${3:-}" -- "$claude_bin" "${args[@]}"
