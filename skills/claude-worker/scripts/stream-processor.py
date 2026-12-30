#!/usr/bin/env python3
"""Supervise one `claude -p --output-format stream-json --verbose` process.

Usage: stream-processor.py --workdir DIR --task-file FILE --model M --effort E
                           [--resumed-from SESSION] -- CLAUDE_BIN ARGS...

Streams progress lines to stdout, mirrors run state to
$CLAUDE_WORKER_RUNS_DIR/<run_id>.json for the monitor plugin, then prints the
model/session/error report that SKILL.md documents.

Python 3.9, standard library only.
"""
import argparse
import collections
import datetime
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time

MAX_EVENTS = 120
MAX_RESULT_CHARS = 100000
TASK_PREVIEW_CHARS = 400
SUMMARY_CHARS = 120
MAX_DIAGNOSTIC_LINES = 200
# How long claude gets to exit after a forwarded signal before it is killed.
KILL_GRACE_SECONDS = 10
# How long to keep reading once claude has exited but a grandchild still holds the pipe.
DRAIN_SECONDS = 3

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
PATH_KEYS = ("file_path", "notebook_path", "path")
# First key present in a tool's input is shown as its target.
TARGET_KEYS = (
    "file_path", "notebook_path", "pattern", "command", "path",
    "url", "query", "description", "skill", "prompt",
)


def now():
    return datetime.datetime.now().astimezone()


def iso(moment):
    return moment.isoformat(timespec="seconds")


def one_line(text, limit=SUMMARY_CHARS):
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[: limit - 1] + "\u2026"


def first_line(text):
    for line in str(text).splitlines():
        if line.strip():
            return one_line(line)
    return ""


def as_dict(value):
    return value if isinstance(value, dict) else {}


def content_blocks(event):
    content = as_dict(event.get("message")).get("content")
    if not isinstance(content, list):
        return []
    return [block for block in content if isinstance(block, dict)]


def tool_result_text(block):
    content = block.get("content")
    if isinstance(content, list):
        content = "\n".join(str(as_dict(part).get("text") or "") for part in content)
    text = str(content or "")
    return text.replace("<tool_use_error>", "").replace("</tool_use_error>", "")


def write_stdout(text):
    try:
        print(text, flush=True)
    except OSError:
        # The terminal went away (EPIPE for a pipe, EIO for a pty). The worker and its
        # state file must carry on.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())


class Worker:
    def __init__(self, opts, command, runs_dir, stream):
        started = now()
        self.command = command
        self.stream = stream
        self.workdir = opts.workdir
        self.task_file = opts.task_file
        self.run_id = "{}-{}".format(started.strftime("%Y%m%d-%H%M%S"), os.getpid())
        self.state_path = os.path.join(runs_dir, self.run_id + ".json")
        self.save_failed = False

        self.child = None
        self.stop_signal = None
        self.final = None  # last `result` event
        self.tool_names = {}  # tool_use id -> tool name, to label tool errors
        self.raw_lines = collections.deque(maxlen=MAX_DIAGNOSTIC_LINES)
        self.stderr_lines = collections.deque(maxlen=MAX_DIAGNOSTIC_LINES)

        with open(self.task_file, encoding="utf-8", errors="replace") as fh:
            preview = fh.read(TASK_PREVIEW_CHARS)

        self.state = {
            "run_id": self.run_id,
            # This supervisor's PID: it outlives claude until the final state is written.
            "pid": os.getpid(),
            "status": "running",
            "workdir": self.workdir,
            "task_file": self.task_file,
            "task_preview": preview,
            "model": opts.model,
            "effort": opts.effort,
            "session_id": "",
            "resumed_from": opts.resumed_from,
            "started_at": iso(started),
            "updated_at": iso(started),
            "finished_at": None,
            "is_error": False,
            "current_activity": "Starting Claude worker...",
            "tool_count": 0,
            "files_touched": [],
            "denied_tools": [],
            "events": [],
            "result": "",
        }

    # --- state and progress output -------------------------------------------------

    def write_state(self):
        self.state["updated_at"] = iso(now())
        tmp = self.state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            # ASCII escapes keep lone surrogates (from truncated emoji) writable.
            json.dump(self.state, fh, indent=2)
            fh.flush()
        os.replace(tmp, self.state_path)

    def save(self):
        """Write state mid-run. A full disk must not kill a paid-for worker, so warn once."""
        try:
            self.write_state()
        except OSError as exc:
            if not self.save_failed:
                self.save_failed = True
                print("warning: cannot write run state: {}".format(exc), file=sys.stderr, flush=True)

    def emit(self, kind, summary, activity=None):
        moment = now()
        events = self.state["events"]
        events.append({"ts": iso(moment), "kind": kind, "summary": summary})
        del events[:-MAX_EVENTS]
        if activity is not None:
            self.state["current_activity"] = activity
        self.save()
        if self.stream:
            write_stdout("[{}] [{}] {}".format(moment.strftime("%H:%M:%S"), kind, summary))

    def absolute(self, path):
        return os.path.normpath(os.path.join(self.workdir, path))

    def display_path(self, path):
        path = self.absolute(path)
        # claude reports resolved paths, e.g. /private/tmp for /tmp.
        for root in (self.workdir, os.path.realpath(self.workdir)):
            if path.startswith(root.rstrip("/") + "/"):
                return os.path.relpath(path, root)
        return path

    # --- stream-json events --------------------------------------------------------

    def handle_line(self, line):
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            return
        try:
            event = json.loads(text)
        except ValueError:
            event = None
        if not isinstance(event, dict):
            self.raw_lines.append(text)
            self.emit("note", one_line(text))
            return
        handler = {
            "system": self.on_system,
            "assistant": self.on_assistant,
            "user": self.on_user,
            "result": self.on_result,
        }.get(event.get("type"))
        if handler:
            handler(event)

    def on_system(self, event):
        if event.get("subtype") != "init":
            return
        session_id = str(event.get("session_id") or "")
        if session_id and session_id == self.state["session_id"]:
            return
        self.state["session_id"] = session_id
        self.state["model"] = event.get("model") or self.state["model"]
        self.emit("init", "model={} session={}".format(self.state["model"], session_id), "Session ready")

    def on_assistant(self, event):
        for block in content_blocks(event):
            kind = block.get("type")
            if kind == "tool_use":
                self.on_tool_use(block)
            elif kind == "text":
                line = first_line(block.get("text") or "")
                if line:
                    self.emit("note", line, line)
            elif kind == "thinking" and self.state["current_activity"] != "Thinking...":
                self.state["current_activity"] = "Thinking..."
                self.save()

    def on_tool_use(self, block):
        name = str(block.get("name") or "?")
        tool_input = as_dict(block.get("input"))
        self.tool_names[block.get("id")] = name
        self.state["tool_count"] += 1

        if name in EDIT_TOOLS:
            for key in PATH_KEYS:
                if tool_input.get(key):
                    path = self.absolute(str(tool_input[key]))
                    if path not in self.state["files_touched"]:
                        self.state["files_touched"].append(path)
                    break

        target = ""
        for key in TARGET_KEYS:
            if tool_input.get(key):
                value = str(tool_input[key])
                target = one_line(self.display_path(value) if key in PATH_KEYS else value)
                break
        if target:
            self.emit("tool", "{} {}".format(name, target), "{}: {}".format(name, target))
        else:
            self.emit("tool", name, name)

    def on_user(self, event):
        for block in content_blocks(event):
            if block.get("type") == "tool_result" and block.get("is_error"):
                name = self.tool_names.get(block.get("tool_use_id"), "tool")
                detail = first_line(tool_result_text(block)) or "failed"
                self.emit("error", "{}: {}".format(name, detail))

    def on_result(self, event):
        self.final = event
        self.state["session_id"] = str(event.get("session_id") or self.state["session_id"])

    # --- process lifecycle ---------------------------------------------------------

    def on_signal(self, signum, _frame):
        first = self.stop_signal is None
        self.stop_signal = signum
        if self.child is not None:
            self.forward_signal(first)

    def forward_signal(self, schedule_kill):
        self.child.send_signal(self.stop_signal)
        if schedule_kill:
            timer = threading.Timer(KILL_GRACE_SECONDS, self.child.kill)
            timer.daemon = True
            timer.start()

    def read_stdout(self, lines):
        for line in self.child.stdout:
            lines.put(line)
        lines.put(None)

    def read_stderr(self):
        for line in self.child.stderr:
            text = line.decode("utf-8", errors="replace").rstrip()
            if not text:
                continue
            self.stderr_lines.append(text)
            try:
                print(text, file=sys.stderr, flush=True)
            except OSError:
                pass  # stderr is closed; the line is still kept for the report

    def run(self):
        for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(signum, self.on_signal)
        self.emit("start", "Session started")

        try:
            with open(self.task_file, "rb") as task:
                self.child = subprocess.Popen(
                    self.command, cwd=self.workdir, stdin=task,
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                )
        except OSError as exc:
            self.stderr_lines.append("cannot start claude: {}".format(exc))
            return self.finish(127)
        if self.stop_signal is not None:  # signalled while Popen was starting
            self.forward_signal(True)

        try:
            lines = queue.Queue()
            threading.Thread(target=self.read_stdout, args=(lines,), daemon=True).start()
            stderr_thread = threading.Thread(target=self.read_stderr, daemon=True)
            stderr_thread.start()
            self.consume(lines)
            returncode = self.child.wait()
            stderr_thread.join(DRAIN_SECONDS)
        except BaseException as exc:
            # A bug here must not leave claude running or the run marked "running".
            self.child.kill()
            self.stderr_lines.append("stream-processor failed: {!r}".format(exc))
            self.finish(1)
            raise
        return self.finish(returncode)

    def consume(self, lines):
        exited_at = None
        while True:
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                if self.child.poll() is None:
                    continue
                exited_at = exited_at or time.monotonic()
                if time.monotonic() - exited_at > DRAIN_SECONDS:
                    return
                continue
            if line is None:
                return
            self.handle_line(line)

    def report_body(self, returncode, failed, stopped):
        final = self.final or {}
        body = str(final.get("result") or final.get("subtype") or "")
        if not failed:
            return body
        parts = [body] if body else []
        if stopped:
            name = signal.Signals(self.stop_signal).name
            parts.insert(0, "Stopped by {} before finishing.".format(name))
        errors = final.get("errors")
        if isinstance(errors, list):
            parts += [str(error) for error in errors if str(error) not in body]
        if self.raw_lines:
            parts.append("\n".join(self.raw_lines))
        if self.stderr_lines:
            parts.append("stderr:\n" + "\n".join(self.stderr_lines))
        if not parts:
            parts.append("claude exited with code {} without a result".format(returncode))
        return "\n\n".join(parts)

    def finish(self, returncode):
        final = self.final or {}
        # Exit code 0 without a `result` event is still a failure: there is no report.
        failed = returncode != 0 or self.final is None or bool(final.get("is_error"))
        stopped = failed and self.stop_signal is not None
        body = self.report_body(returncode, failed, stopped)
        models = ", ".join(as_dict(final.get("modelUsage"))) or self.state["model"]
        denied = sorted({
            str(as_dict(item).get("tool_name") or "?")
            for item in final.get("permission_denials") or []
        })

        stored = body
        if len(stored) > MAX_RESULT_CHARS:
            stored = stored[:MAX_RESULT_CHARS] + "\n[truncated]"
        self.state.update(
            status="stopped" if stopped else "error" if failed else "completed",
            is_error=failed,
            finished_at=iso(now()),
            model=models,
            denied_tools=denied,
            result=stored,
        )
        if stopped:
            self.emit("stop", "Stopped by {}".format(signal.Signals(self.stop_signal).name), "Stopped")
        elif failed:
            self.emit("error", "Failed: {}".format(first_line(body)), "Failed")
        else:
            self.emit("done", "Completed", "Completed")

        report = [
            "model: " + models,
            "session: " + self.state["session_id"],
            "error: " + str(failed),
        ]
        if denied:
            report.append("denied tools: " + ", ".join(denied))
        report += ["---", body]
        write_stdout("\n".join(report))
        return 1 if failed else 0


def main():
    argv = sys.argv[1:]
    if "--" not in argv or argv[-1] == "--":
        print(__doc__, file=sys.stderr)
        return 2
    split = argv.index("--")
    parser = argparse.ArgumentParser(description="Supervise one Claude worker")
    parser.add_argument("--workdir", required=True)
    parser.add_argument("--task-file", required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--effort", required=True)
    parser.add_argument("--resumed-from", default="")
    opts = parser.parse_args(argv[:split])
    opts.workdir = os.path.abspath(opts.workdir)
    opts.task_file = os.path.abspath(opts.task_file)

    for out in (sys.stdout, sys.stderr):
        out.reconfigure(encoding="utf-8", errors="replace")

    runs_dir = os.path.abspath(
        os.environ.get("CLAUDE_WORKER_RUNS_DIR")
        or os.path.expanduser("~/.gemini/config/claude-worker-runs")
    )
    stream = os.environ.get("CLAUDE_WORKER_STREAM", "1") != "0"
    try:
        os.makedirs(runs_dir, exist_ok=True)
        worker = Worker(opts, argv[split + 1:], runs_dir, stream)
        worker.write_state()
    except OSError as exc:
        # Nothing has been spent yet, so fail here instead of running unmonitored.
        print("cannot set up the run: {}".format(exc), file=sys.stderr)
        return 2
    return worker.run()


if __name__ == "__main__":
    sys.exit(main())
