---
name: claude-worker
description: >-
  Delegates implementation tasks to Claude workers that run through the local Claude Code CLI
  on the user's own Claude subscription. Use when the user asks for a Claude worker, wants
  work done on their Claude subscription, or says things like "have Opus do it",
  "delegate this to Claude", or "클로드 워커".
---

# Claude worker

You are the orchestrator: plan, split, delegate, review. The Claude worker writes the code.
Do not use the built-in Claude models or `/swarm` for this; those use Google quota.

1. Write each task to its own file in the temp directory. The worker sees none of this
   conversation, so include the goal, relevant paths, constraints, files it may change,
   and how completion is judged.
2. Run `bash <skill-dir>/scripts/claude-worker.sh <workdir> <task-file>`, where `<skill-dir>` is
   the absolute path of the directory that contains this `SKILL.md`. Run it outside the sandbox
   (it needs network access and the Claude login). It can take minutes: run it as a background
   task and wait for it to finish.
3. Live progress lines stream first, followed by a final summary block starting with
   `model:`, `session:`, `error:`, then the worker's report (set `CLAUDE_WORKER_STREAM=0`
   to omit live progress lines). Read the actual changes and run the tests yourself; do
   not rely on the report alone.
4. For fixes, write a new task file and pass the `session:` value as the third argument.

- Run at most 2 workers at once, only when their files do not overlap. They share the
  user's Claude subscription limit.
- Workers can edit files, but shell commands may be denied. You run builds and tests. If a worker
  truly needs a command, set `CLAUDE_WORKER_TOOLS`, for example `"Bash(npm test *)"`.
- If a worker fails on a usage limit or login, stop and tell the user. Do not do the work
  yourself or switch to another model without asking.
