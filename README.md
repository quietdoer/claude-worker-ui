# Claude Worker UI

An [Antigravity](https://antigravity.google) plugin that hands coding tasks to
[Claude Code](https://claude.com/claude-code) workers on your own Claude subscription, and shows
what they are doing in a live panel.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/preview-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="assets/preview-light.png" />
  <img alt="Claude Worker UI live side-pane panel inside Antigravity" src="assets/preview-light.png" width="100%" />
</picture>

It bundles two parts:

- **`/claude-worker` skill**: Antigravity plans and reviews; a local `claude -p` process writes the
  code. Progress streams into the conversation, followed by the worker's report.
- **Claude CLI panel**: a Claude-styled view of running and recent workers, with their
  conversation, tool calls, token usage and touched files. It follows the active worker until you
  pick one yourself.

## Install

You need:

- macOS or Linux
- [Claude Code CLI](https://claude.com/claude-code), signed in to a Claude subscription
- Node.js 20 or newer
- Python 3.9 or newer

```sh
agy plugin install https://github.com/quietdoer/claude-worker-ui
```

There is no build step; the bundled files in `dist/` are part of the repository.

## Usage

**Delegate a task.** Type `/claude-worker` followed by what you want done:

```text
/claude-worker Add pagination to the orders API and cover it with tests
```

Workers can edit files in the project without asking. Shell commands may be denied, so Antigravity
runs builds and tests itself. To allow specific commands, set `CLAUDE_WORKER_TOOLS`.

Workers use your subscription limits. The script ignores `ANTHROPIC_API_KEY`, so a key in your
environment is not billed by accident.

**Watch it work.** Open **Claude CLI** from Antigravity's left sidebar, or from the `+` menu in the
side pane.

## Optional: delegate automatically

The plugin never delegates on its own. If you want Antigravity to send implementation work to Claude
by default, opt in by saving this as `~/.gemini/config/rules/claude-worker.md`. It is not
bundled as an active rule. Delete the file to opt out.

```markdown
---
trigger: always_on
---

# Delegate implementation to Claude workers

- For non-trivial coding tasks, use the `claude-worker` skill: plan the work, delegate the
  implementation, then review the changes and run the tests yourself.
- Do small edits, questions and code reading directly, without a worker.
- If a worker stops on a usage limit or login problem, tell me instead of switching models.
```

## Privacy

- The panel runs locally and makes no outbound network requests. There is no telemetry.
- The panel treats `~/.claude/` as strictly read-only. It reads session transcripts and the session
  registry there, and uses `ps` and `lsof` to find live `claude` processes.
- Run records, including the start of each task and the worker's report, are stored as JSON in
  `~/.gemini/config/claude-worker-runs/`. You can delete finished ones at any time.
- A worker is a normal Claude Code session. Claude Code itself talks to Anthropic and saves its
  history in `~/.claude/`, exactly as when you run `claude` yourself.
- The skill only invokes the unmodified official `claude` CLI locally under your own login. It
  never extracts OAuth tokens, reads keychains, or proxies credentials. Keep usage within normal
  personal development; for shared team or always-on production automation, use standard Anthropic
  API keys.

## Configuration

Everything is optional.

| Variable | Used by | Default | Purpose |
| --- | --- | --- | --- |
| `CLAUDE_WORKER_MODEL` | skill | `opus` | Model name or alias. `opus` is the latest Opus |
| `CLAUDE_WORKER_EFFORT` | skill | `high` | Value for Claude Code's `--effort` |
| `CLAUDE_WORKER_TOOLS` | skill | none | Extra tools to allow, for example `Bash(npm test *)` |
| `CLAUDE_WORKER_STREAM` | skill | `1` | `0` hides live progress lines |
| `CLAUDE_BIN` | skill | auto-detected | Path to the `claude` executable |
| `CLAUDE_WORKER_RUNS_DIR` | both | `~/.gemini/config/claude-worker-runs` | Where run records are kept. Use the same value for both |
| `CLAUDE_DIR` | panel | `CLAUDE_CONFIG_DIR`, or `~/.claude` | Claude Code data directory to read |
| `CLAUDE_MONITOR_IGNORE_PROJECTS` | panel | none | Projects to hide, as comma-separated parts of their names |

`CLAUDE_MONITOR_IGNORE_PROJECTS` ignores case and is compared with the directory names in
`~/.claude/projects/`, where every character other than a letter or digit becomes `-`. To hide
`~/code/my_app`, use `code-my-app`.

Antigravity starts the panel's server, which may not see variables from your shell profile. If a
panel setting has no effect, add it as `env` to the `monitor` entry in the installed plugin's
`mcp_config.json`:

```json
"env": { "CLAUDE_MONITOR_IGNORE_PROJECTS": "scratch,code-my-app" }
```

## Development

```sh
npm install && npm run build
agy plugin validate --strict .
```

The build writes `dist/app.html` and `dist/server.mjs`. Commit both, because installs use them as
they are. After a rebuild, reopen the panel for UI changes and restart the MCP server for server
changes.

| Path | Contents |
| --- | --- |
| `server/` | MCP server: finds sessions and works out what they are doing |
| `ui/` | The panel |
| `skills/claude-worker/` | The skill and the scripts that run a worker |
| `bin/run-server.sh` | Finds Node.js and starts the server |

The server is called `monitor` in `mcp_config.json` to keep tool names short: Antigravity prefixes
them with `mcp_<plugin>_<server>_`.

### Known limits

- The panel looks through the 250 newest transcripts and loads up to 80, plus any that are live or
  have a run record.
- A session waiting for a permission answer shows as Active, because its transcript does not record
  the wait.
- Without `ps` and `lsof`, some live sessions may show as Done.

## License

[MIT](LICENSE). This is an independent project, not affiliated with Anthropic or Google.
