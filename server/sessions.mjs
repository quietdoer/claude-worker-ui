// Finds every local Claude Code session and works out what it is doing.
//
// Sources: transcripts and the session registry in ~/.claude, the process list, and optional
// claude-worker run files. ~/.claude is READ-ONLY here: the only delete in this file is
// clearFinishedRuns(), and it refuses to run against anything inside that directory.
import { execFile } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const CLAUDE_DIR =
  process.env.CLAUDE_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
export const RUNS_DIR =
  process.env.CLAUDE_WORKER_RUNS_DIR || path.join(homedir(), ".gemini/config/claude-worker-runs");
const PROJECTS_DIR = path.join(CLAUDE_DIR, "projects");
const REGISTRY_DIR = path.join(CLAUDE_DIR, "sessions");
const IGNORED_PROJECTS = (process.env.CLAUDE_MONITOR_IGNORE_PROJECTS ?? "")
  .split(",")
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean);

const MAX_SESSIONS = 80;
// How many of the newest transcripts to look through for MAX_SESSIONS worker sessions.
const MAX_SCAN_CANDIDATES = 250;
const PEEK_BYTES = 4096;
const MAX_THREAD_ITEMS = 60;
const MAX_GROUP_STEPS = 80;
const MAX_SESSION_BYTES = 400 * 1024;
const TITLE_CHARS = 80;
const PROMPT_CHARS = 600;
const USER_TEXT_CHARS = 20_000;
const ASSISTANT_TEXT_CHARS = 20_000;
const RESPONSE_CHARS = 50_000;
const SUMMARY_CHARS = 200;

const CHUNK_BYTES = 4 * 1024 * 1024;
const PARSE_CONCURRENCY = 4;
// A snapshot waits this long for transcripts. Slower ones finish in the background and are
// reported as loading_count until then.
const PARSE_BUDGET_MS = 150;

const COMMAND_TIMEOUT_MS = 1500;
const COMMAND_MAX_BYTES = 32 * 1024 * 1024;
// A process list older than FRESH is refreshed in the background; older than STALE, awaited.
const PROCESS_FRESH_MS = 1500;
const PROCESS_STALE_MS = 10_000;

const RECENT_WRITE_MS = 20_000; // a session that wrote this recently counts as active
const BIND_WINDOW_MS = 120_000; // how recent a transcript must be to match a process by cwd
const CLOCK_SLACK_MS = 1000; // ps reports elapsed time in whole seconds
const RUN_SETTLE_MS = 5000; // transcript writes this soon after a run ends still belong to it

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PATH_KEYS = ["file_path", "notebook_path", "path"];
// The first key present in a tool's input is shown as its target.
const TARGET_KEYS = [
  "file_path", "notebook_path", "pattern", "command", "path",
  "url", "query", "description", "skill", "prompt",
];

const warned = new Set();
function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(message);
}

// --- small helpers ------------------------------------------------------------------

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const parseTime = (value) => Date.parse(value ?? "") || 0;
const clip = (text, limit) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text);

function firstLine(text) {
  const line = String(text).split("\n").find((candidate) => candidate.trim()) ?? "";
  return clip(line.trim().replace(/\s+/g, " "), SUMMARY_CHARS);
}

/** The first line of a prompt that says something, without Markdown markers or a "Task:" label. */
function titleLine(text) {
  const line = text.split("\n").find((candidate) => /[\p{L}\p{N}]/u.test(candidate)) ?? "";
  const plain = line
    .replace(/`|\*\*|__/g, "")
    .replace(/^[\s#>*-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return clip(plain.replace(/^(?:task|fix round \d+):\s*/i, "") || plain, TITLE_CHARS);
}

function displayPath(cwd, file) {
  const relative = path.relative(cwd, file);
  return relative && !relative.startsWith("..") ? relative : file;
}

/** Directory entries, or [] when the directory does not exist: every source is optional. */
function listDir(dir, warnings) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") warnings.push(`Cannot read ${dir}: ${error.code}`);
    return [];
  }
}

/** Whether CLAUDE_MONITOR_IGNORE_PROJECTS covers a directory name under ~/.claude/projects. */
function isIgnored(projectDir) {
  const name = projectDir.toLowerCase();
  return IGNORED_PROJECTS.some((entry) => name.includes(entry));
}

/** The same check for a working directory, which Claude turns into that name. */
const isIgnoredCwd = (cwd) => isIgnored(String(cwd ?? "").replace(/[^a-z0-9]/gi, "-"));

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM"; // exists, but owned by another user
  }
}

// --- transcript records -------------------------------------------------------------

const RECORD_TYPES = new Set(["user", "assistant", "system", "result", "last-prompt", "custom-title"]);
const LEADING_TYPE = /^\{\s*"type"\s*:\s*"([^"]+)"/;
const ANY_RECORD_TYPE = /"type"\s*:\s*"(?:user|assistant|system|result|last-prompt|custom-title)"/;

function newTranscript() {
  return {
    cwd: "",
    entrypoint: "",
    title: "",
    startedMs: 0,
    updatedMs: 0,
    model: "",
    firstPrompt: "",
    userPrompt: "",
    lastPrompt: "",
    messages: 0,
    turns: 0,
    files: new Set(),
    toolSteps: new Map(), // tool_use id -> its step in the thread; also the tool count
    usage: new Map(), // message id -> latest usage
    tokens: { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
    thread: [], // latest conversation items: user, tools, assistant, system
    itemCount: 0, // items ever added; gives each one an id that stays stable across polls
    activity: "",
    response: "",
    responseId: "",
    assistantId: "",
    stopReason: null,
    lastEventType: "",
  };
}

const timestampOf = (data, record) => record.timestamp ?? iso(data.updatedMs || Date.now());

function pushItem(data, record, item) {
  data.thread.push({ id: data.itemCount, ts: timestampOf(data, record), ...item });
  data.itemCount += 1;
  if (data.thread.length > MAX_THREAD_ITEMS) data.thread.shift();
}

function pushUser(data, record, text) {
  pushItem(data, record, { kind: "user", text: clip(text, USER_TEXT_CHARS) });
}

/** Adds a tool call to the open group, or starts a group if a message came in between. */
function pushTool(data, record, block, name, target, filePath) {
  const step = { id: block.id, ts: timestampOf(data, record), name, target };
  if (filePath) step.file_path = filePath;
  data.toolSteps.set(block.id, step);
  const last = data.thread.at(-1);
  if (last?.kind !== "tools") {
    pushItem(data, record, { kind: "tools", total: 1, steps: [step] });
    return;
  }
  last.total += 1;
  last.steps.push(step);
  if (last.steps.length > MAX_GROUP_STEPS) last.steps.shift();
}

function pushAssistantText(data, record, messageId, text, isError) {
  const last = data.thread.at(-1);
  if (messageId && last?.kind === "assistant" && last.message_id === messageId) {
    if (!last.text.endsWith(text)) last.text = clip(`${last.text}\n\n${text}`, ASSISTANT_TEXT_CHARS);
    return;
  }
  pushItem(data, record, {
    kind: "assistant",
    message_id: messageId ?? "",
    text: clip(text, ASSISTANT_TEXT_CHARS),
    ...(isError && { is_error: true }),
  });
}

function pushSystem(data, record, text, isError = false) {
  const last = data.thread.at(-1);
  if (last?.kind === "system" && last.text === text) return; // API retries repeat the same error
  pushItem(data, record, { kind: "system", text, ...(isError && { is_error: true }) });
}

/** The session is back at the prompt without an assistant reply (interrupt, local command). */
function endTurn(data, reason) {
  data.stopReason = reason;
  data.lastEventType = "system";
}

function promptText(text) {
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (!command) return text;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  return `${command[1]} ${args?.[1] ?? ""}`.trim();
}

function resultText(block) {
  const content = Array.isArray(block.content)
    ? block.content.map((part) => part?.text ?? "").join("\n")
    : String(block.content ?? "");
  return content.replace(/<\/?tool_use_error>/g, "");
}

function onUser(data, record) {
  // Older versions keep subagent transcripts next to the sessions. They hold only sidechain
  // records, so leaving those uncounted drops them from the list as empty.
  if (record.isSidechain) return;
  data.messages += 1;
  if (record.isMeta) return;
  const content = record.message?.content;
  const blocks = Array.isArray(content) ? content : [{ type: "text", text: String(content ?? "") }];

  const results = blocks.filter((block) => block?.type === "tool_result");
  for (const block of results) {
    const step = block.is_error && data.toolSteps.get(block.tool_use_id);
    if (step) Object.assign(step, { is_error: true, error: firstLine(resultText(block)) || "Failed" });
  }

  const text = blocks
    .filter((block) => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
  if (text.startsWith("[Request interrupted")) {
    pushSystem(data, record, "Interrupted by user");
    data.activity = "Interrupted by user";
    endTurn(data, "interrupted");
    return;
  }
  if (/^<(?:local-command-|bash-std)/.test(text)) {
    endTurn(data, "local_command");
    return;
  }

  data.lastEventType = "user";
  const injected = record.isCompactSummary || /^<(?:task-notification|system-reminder)/.test(text);
  if (!text || results.length || injected) return;
  const prompt = promptText(text);
  data.turns += 1;
  data.userPrompt = clip(prompt, PROMPT_CHARS);
  // A slash command such as /model makes a poor title, so a real prompt replaces it.
  if (!data.firstPrompt || data.firstPrompt.startsWith("/")) data.firstPrompt = data.userPrompt;
  data.activity = "Thinking...";
  pushUser(data, record, prompt);
}

function countUsage(data, message) {
  if (!message.id || !message.usage) return;
  // One message spans several records that repeat its usage, so replace instead of adding.
  const previous = data.usage.get(message.id);
  const next = {
    input: message.usage.input_tokens ?? 0,
    output: message.usage.output_tokens ?? 0,
    cache_read: message.usage.cache_read_input_tokens ?? 0,
    cache_creation: message.usage.cache_creation_input_tokens ?? 0,
  };
  for (const key of Object.keys(next)) data.tokens[key] += next[key] - (previous?.[key] ?? 0);
  data.usage.set(message.id, next);
}

function onToolUse(data, record, block) {
  if (data.toolSteps.has(block.id)) return;
  const name = String(block.name ?? "?");
  const input = block.input ?? {};

  // `path` is a file for the edit tools, but usually a directory for search tools.
  const file = input.file_path || input.notebook_path || (EDIT_TOOLS.has(name) && input.path);
  const filePath = file ? path.resolve(data.cwd || "/", String(file)) : "";
  if (filePath && EDIT_TOOLS.has(name)) data.files.add(filePath);

  const key = TARGET_KEYS.find((candidate) => input[candidate]);
  let target = key ? String(input[key]) : "";
  if (PATH_KEYS.includes(key)) target = displayPath(data.cwd, path.resolve(data.cwd || "/", target));
  target = firstLine(target);
  pushTool(data, record, block, name, target, filePath);
  if (!record.isSidechain) data.activity = target ? `${name}: ${target}` : name;
}

function onAssistant(data, record) {
  const message = record.message ?? {};
  const blocks = Array.isArray(message.content) ? message.content : [];
  countUsage(data, message);
  // In block order, so text and tool calls of one message land in the thread as they happened.
  for (const block of blocks) {
    if (block?.type === "tool_use") onToolUse(data, record, block);
    // A subagent's text is not the session's own.
    if (record.isSidechain || block?.type !== "text" || !block.text?.trim()) continue;
    pushAssistantText(data, record, message.id, block.text, record.isApiErrorMessage);
    data.activity = firstLine(block.text);
    const continues = message.id && message.id === data.responseId;
    if (!continues) data.response = block.text;
    else if (!data.response.endsWith(block.text)) data.response += `\n\n${block.text}`;
    data.response = clip(data.response, RESPONSE_CHARS);
    data.responseId = message.id;
  }
  if (record.isSidechain) return;

  data.messages += 1;
  if (message.model && message.model !== "<synthetic>") data.model = message.model;
  const usesTool = blocks.some((block) => block?.type === "tool_use");
  const stopReason = message.stop_reason ?? (usesTool ? "tool_use" : null);
  // Partial records of the same message may lack a stop reason; keep the one already seen.
  if (stopReason || message.id !== data.assistantId) data.stopReason = stopReason;
  data.assistantId = message.id;
  data.lastEventType = "assistant";
}

function onSystem(data, record) {
  // Hooks log system records between a prompt and its reply; the session is still working then.
  if (record.subtype === "local_command") endTurn(data, "local_command");
  else if (data.lastEventType !== "user") data.lastEventType = "system";

  if (record.subtype === "compact_boundary") {
    pushSystem(data, record, "Conversation compacted");
  } else if (record.subtype === "api_error") {
    const detail = record.error?.message ?? record.content;
    pushSystem(data, record, `API error${typeof detail === "string" ? `: ${firstLine(detail)}` : ""}`, true);
  }
}

function onResult(data, record) {
  data.lastEventType = "result";
  data.stopReason = "end_turn";
  if (typeof record.result === "string" && record.result) data.response = clip(record.result, RESPONSE_CHARS);
  if (record.is_error) pushSystem(data, record, firstLine(record.result || record.subtype || "Failed"), true);
}

function applyRecord(data, record) {
  if (record.cwd && !data.cwd) data.cwd = record.cwd;
  if (!data.entrypoint && typeof record.entrypoint === "string") data.entrypoint = record.entrypoint;
  const time = parseTime(record.timestamp);
  if (time) {
    data.startedMs ||= time;
    data.updatedMs = Math.max(data.updatedMs, time);
  }
  switch (record.type) {
    case "user":
      return onUser(data, record);
    case "assistant":
      return onAssistant(data, record);
    case "system":
      return onSystem(data, record);
    case "result":
      return onResult(data, record);
    case "last-prompt":
      data.lastPrompt = clip(String(record.lastPrompt ?? ""), PROMPT_CHARS);
      return;
    case "custom-title":
      data.title = String(record.customTitle ?? "");
  }
}

function applyLine(data, line, file) {
  // The multi-megabyte api-request-* records start with their type, so a peek skips them
  // without decoding. Message records carry their type further in and need a full scan.
  const leading = LEADING_TYPE.exec(line.toString("latin1", 0, 80));
  if (leading && !RECORD_TYPES.has(leading[1])) return;
  const text = line.toString("utf8");
  if (!leading && !ANY_RECORD_TYPE.test(text)) return;
  try {
    applyRecord(data, JSON.parse(text));
  } catch (error) {
    warnOnce(`${file.path}: skipped a bad record: ${error.message}`);
  }
}

// --- incremental transcript cache ---------------------------------------------------

/** path -> { ino, mtimeMs, size, scan, offset, partial, data, ready, error, pending } */
const cache = new Map();
let scanCount = 0;

function isCurrent(file) {
  const entry = cache.get(file.path);
  return Boolean(
    entry?.ready &&
      !entry.pending &&
      entry.ino === file.ino &&
      entry.mtimeMs === file.mtimeMs &&
      entry.size === file.size,
  );
}

function consume(entry, chunk, file) {
  let start = 0;
  for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
    let line = chunk.subarray(start, end);
    if (entry.partial.length) {
      line = Buffer.concat([...entry.partial, line]);
      entry.partial = [];
    }
    if (line.length) applyLine(entry.data, line, file);
  }
  // Copy the tail so it does not keep the whole chunk in memory.
  if (start < chunk.length) entry.partial.push(Buffer.from(chunk.subarray(start)));
}

async function readAppended(entry, file) {
  const handle = await open(file.path, "r");
  try {
    while (entry.offset < file.size) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, file.size - entry.offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, entry.offset);
      if (!bytesRead) break;
      entry.offset += bytesRead;
      consume(entry, chunk.subarray(0, bytesRead), file);
    }
  } finally {
    await handle.close();
  }
}

/** Brings one transcript up to date. Concurrent callers share the same read. */
function refreshTranscript(file) {
  let entry = cache.get(file.path);
  if (entry?.pending) return entry.pending;
  // A slow background pass can hold an older stat than the one already applied. Its smaller
  // size would look like a truncated file.
  if (isCurrent(file) || entry?.scan > file.scan) return Promise.resolve();
  if (!entry || entry.ino !== file.ino || file.size < entry.offset) {
    entry = { ino: file.ino, offset: 0, partial: [], data: newTranscript(), ready: false };
    cache.set(file.path, entry);
  }
  entry.scan = file.scan;
  entry.pending = readAppended(entry, file)
    .then(
      () => Object.assign(entry, { mtimeMs: file.mtimeMs, size: file.size, ready: true, error: null }),
      (error) => {
        if (error.code === "ENOENT") cache.delete(file.path); // removed since the scan
        else entry.error = `Cannot read ${file.path}: ${error.code ?? error.message}`;
      },
    )
    .finally(() => {
      entry.pending = null;
    });
  return entry.pending;
}

async function refreshTranscripts(files) {
  const queue = files.filter((file) => !isCurrent(file));
  const drain = async () => {
    for (let file; (file = queue.shift()); ) await refreshTranscript(file);
  };
  await Promise.all(Array.from({ length: PARSE_CONCURRENCY }, drain));
}

async function withinBudget(work, budgetMs) {
  let timer;
  await Promise.race([
    work,
    new Promise((resolve) => {
      timer = setTimeout(resolve, budgetMs);
    }),
  ]);
  clearTimeout(timer);
}

/** session id -> transcript file. Synchronous stats are several times faster than async ones. */
function listTranscripts(warnings) {
  const files = new Map();
  scanCount += 1;
  for (const project of listDir(PROJECTS_DIR, warnings)) {
    if (!project.isDirectory() || isIgnored(project.name)) continue;
    const dir = path.join(PROJECTS_DIR, project.name);
    for (const item of listDir(dir, warnings)) {
      if (!item.isFile() || !item.name.endsWith(".jsonl")) continue;
      const filePath = path.join(dir, item.name);
      const stat = statSync(filePath, { throwIfNoEntry: false });
      if (!stat?.size) continue;
      const id = item.name.slice(0, -".jsonl".length);
      if (files.get(id)?.mtimeMs >= stat.mtimeMs) continue;
      files.set(id, {
        id,
        path: filePath,
        project: project.name,
        scan: scanCount,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs: stat.birthtimeMs,
      });
    }
  }
  return files;
}

// Quotes inside prompts are escaped in JSON, so this cannot match text that someone typed.
const ENTRYPOINT = /"entrypoint"\s*:\s*"([^"]+)"/;
const entrypoints = new Map(); // session id -> { ino, value }; value is "" while unknown

/** The first entrypoint in the start of a transcript, or "" if it comes later or not at all. */
function peekEntrypoint(file) {
  let fd;
  try {
    fd = openSync(file.path, "r");
    const chunk = Buffer.alloc(PEEK_BYTES);
    const bytesRead = readSync(fd, chunk, 0, PEEK_BYTES, 0);
    return ENTRYPOINT.exec(chunk.toString("latin1", 0, bytesRead))?.[1] ?? "";
  } catch {
    return ""; // unknown files are parsed, and parsing reports why one cannot be read
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function entrypointOf(file) {
  let known = entrypoints.get(file.id);
  if (known?.ino !== file.ino) {
    known = { ino: file.ino, value: peekEntrypoint(file) };
    entrypoints.set(file.id, known);
  }
  // A long first prompt pushes the entrypoint out of the peek; parsing finds it later.
  const parsed = cache.get(file.path);
  if (!known.value && parsed?.ino === file.ino) known.value = parsed.data.entrypoint;
  return known.value;
}

/**
 * The newest transcripts, at most MAX_SESSIONS. With `workersOnly`, those known to come from
 * something other than `claude -p` are passed over, so that they cannot crowd workers out.
 */
function pickNewest(files, workersOnly) {
  const newest = [...files.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!workersOnly || newest.length <= MAX_SESSIONS) return newest.slice(0, MAX_SESSIONS);

  for (const id of entrypoints.keys()) if (!files.has(id)) entrypoints.delete(id);
  const picked = [];
  for (const file of newest.slice(0, MAX_SCAN_CANDIDATES)) {
    const entrypoint = entrypointOf(file);
    if (entrypoint && !isWorkerEntrypoint(entrypoint)) continue;
    picked.push(file);
    if (picked.length === MAX_SESSIONS) break;
  }
  return picked;
}

// --- live processes -----------------------------------------------------------------

const SUBCOMMANDS = new Set([
  "agents", "auth", "config", "daemon", "doctor", "install", "mcp", "plugin", "setup-token", "update",
]);
const SESSION_ARG = /--session-id[= ]([0-9a-f]{8}-[0-9a-f-]{27})/i;
const RESUME_ARG = /(?:--resume|-r)[= ]([0-9a-f]{8}-[0-9a-f-]{27})/i;

const scan = { at: 0, commands: new Map(), processes: [], failed: false, pending: null };
const cwds = new Map(); // pid -> cwd, looked up once per process
const boundByCwd = new Map(); // pid -> session id, kept after the bind window passes

function execute(command, args) {
  return new Promise((resolve) => {
    const options = { timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BYTES };
    execFile(command, args, options, (error, stdout) => {
      // lsof exits 1 when any pid has gone, and still prints the others.
      if (error && !stdout) warnOnce(`${command} failed: ${error.message}`);
      resolve(stdout ?? "");
    });
  });
}

const RUNTIME_PREFIX = /^(?:\S*\/)?(?:node|bun|deno)\s+(?:-\S+\s+)*/;
const CLAUDE_EXECUTABLE = /^(?:\S*\/)?claude(?=\s|$)/;
// An absolute path with spaces in it, as in "/Users/me/Library/Application Support/x/claude".
// Stops at " -" and " /", where an argument begins.
const SPACED_CLAUDE_EXECUTABLE = /^\/(?:(?!\s[-/]).)*?\/claude(?=\s|$)/;

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Arguments of a `claude` command line, or null if the executable is something else. */
function claudeArgs(command) {
  const line = command.replace(RUNTIME_PREFIX, "");
  let executable = CLAUDE_EXECUTABLE.exec(line)?.[0];
  if (!executable) {
    executable = SPACED_CLAUDE_EXECUTABLE.exec(line)?.[0];
    // ps does not quote, so "/usr/bin/vim notes/claude" looks the same. There, the part before
    // the first space is a program of its own.
    if (!executable || isFile(executable.split(/\s/, 1)[0])) return null;
  }
  return line.slice(executable.length).split(/\s+/).filter(Boolean);
}

function elapsedMs(etime) {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!match) return 0;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

function describeProcess(pid, etime, command) {
  const args = claudeArgs(command);
  if (!args || SUBCOMMANDS.has(args[0])) return null;
  let mode = "interactive";
  if (/--input-format[= ]stream-json/.test(command)) mode = "managed";
  else if (args.includes("-p") || args.includes("--print")) mode = "worker";
  // A forked session gets a new id, so the resumed one is not the one being written.
  const resumed = args.includes("--fork-session") ? null : RESUME_ARG.exec(command);
  const sessionId = (SESSION_ARG.exec(command) ?? resumed)?.[1] ?? "";
  return { pid, mode, sessionId, startedMs: Date.now() - elapsedMs(etime) };
}

function readRegistry(warnings) {
  const entries = new Map();
  for (const item of listDir(REGISTRY_DIR, warnings)) {
    if (!item.isFile() || !item.name.endsWith(".json")) continue;
    try {
      const entry = JSON.parse(readFileSync(path.join(REGISTRY_DIR, item.name), "utf8"));
      if (entry?.sessionId && isAlive(entry.pid)) entries.set(entry.pid, entry);
    } catch {
      // Claude is rewriting or removing this file right now; the next poll picks it up.
    }
  }
  return entries;
}

async function scanProcesses() {
  const output = await execute("ps", ["-ax", "-o", "pid=,etime=,command="]);
  const commands = new Map();
  const processes = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    commands.set(pid, match[3]);
    const found = describeProcess(pid, match[2], match[3]);
    if (found) processes.push(found);
  }

  const known = new Set(processes.map(({ pid }) => pid));
  for (const pid of cwds.keys()) if (!known.has(pid)) cwds.delete(pid);
  for (const pid of boundByCwd.keys()) if (!known.has(pid)) boundByCwd.delete(pid);

  const registry = readRegistry([]);
  const unknown = processes
    .filter(({ pid, sessionId }) => !sessionId && !registry.has(pid) && !cwds.has(pid))
    .map(({ pid }) => pid);
  if (unknown.length) {
    const listing = await execute("lsof", ["-a", "-d", "cwd", "-Fn", "-p", unknown.join(",")]);
    let pid = 0;
    for (const line of listing.split("\n")) {
      if (line[0] === "p") pid = Number(line.slice(1));
      else if (line[0] === "n") cwds.set(pid, line.slice(1));
    }
  }
  Object.assign(scan, { at: Date.now(), commands, processes, failed: commands.size === 0 });
}

function refreshProcesses() {
  scan.pending ??= scanProcesses().finally(() => {
    scan.pending = null;
  });
  return scan.pending;
}

async function liveProcesses() {
  const age = Date.now() - scan.at;
  if (age > PROCESS_STALE_MS) await refreshProcesses();
  else if (age > PROCESS_FRESH_MS) void refreshProcesses();
  return scan.processes.filter(({ pid }) => isAlive(pid));
}

function formatTmux(tmux) {
  if (!tmux) return "";
  if (typeof tmux !== "object") return String(tmux);
  return Object.values(tmux)
    .filter((value) => value !== null && typeof value !== "object")
    .join(" ");
}

/** `claude -p` records "sdk-cli". */
const isWorkerEntrypoint = (entrypoint) => entrypoint.startsWith("sdk");

/** Best guess when no process or worker run shows how the session was started. */
function modeFromEntrypoint(entrypoint) {
  if (isWorkerEntrypoint(entrypoint)) return "worker";
  // Older versions of Claude Code do not record an entrypoint.
  return !entrypoint || entrypoint === "cli" ? "interactive" : "managed";
}

/** session id -> { pid, mode, startedMs, tmux } for everything except matches by cwd. */
function bindKnownProcesses(processes, registry) {
  const live = new Map();
  const byPid = new Map(processes.map((item) => [item.pid, item]));
  for (const [pid, entry] of registry) {
    // A leftover registry file may name a pid that now belongs to another program.
    const command = scan.commands.get(pid);
    if (command !== undefined && !/claude/i.test(command)) continue;
    const known = byPid.get(pid);
    live.set(entry.sessionId, {
      pid,
      // `kind` is "interactive" even for `claude -p`, so trust the arguments first.
      mode: known?.mode ?? modeFromEntrypoint(String(entry.entrypoint ?? "")),
      startedMs: known?.startedMs ?? (parseTime(entry.startedAt) || Number(entry.startedAt) || 0),
      tmux: formatTmux(entry.tmux),
    });
  }
  for (const item of processes) {
    const sessionId = item.sessionId || boundByCwd.get(item.pid);
    if (sessionId && !registry.has(item.pid) && !live.has(sessionId)) live.set(sessionId, item);
  }
  return live;
}

/** Matches the remaining processes to the newest unclaimed transcript in their directory. */
function bindByCwd(live, processes, registry, files) {
  const claimed = new Set([...live.values()].map(({ pid }) => pid));
  const pending = processes
    .filter(({ pid, sessionId }) => !sessionId && !registry.has(pid) && !claimed.has(pid) && cwds.has(pid))
    .sort((a, b) => b.startedMs - a.startedMs);
  const recent = files
    .filter((file) => Date.now() - file.mtimeMs < BIND_WINDOW_MS)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of pending) {
    const match = recent.find(
      (file) =>
        !live.has(file.id) &&
        cache.get(file.path)?.data.cwd === cwds.get(item.pid) &&
        // Written before this process started: it belongs to an earlier one.
        file.mtimeMs >= item.startedMs - CLOCK_SLACK_MS,
    );
    if (!match) continue;
    live.set(match.id, item);
    boundByCwd.set(item.pid, match.id);
  }
}

// --- claude-worker run files --------------------------------------------------------

// No dots or slashes, so an id can never leave RUNS_DIR.
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const runCache = new Map(); // file name -> { mtimeMs, size, run }

/** All runs, newest first. Runs whose process died without a final state become "stopped". */
function loadRuns(warnings) {
  const names = listDir(RUNS_DIR, warnings)
    .filter((item) => item.isFile() && item.name.endsWith(".json"))
    .map((item) => item.name);
  const present = new Set(names);
  for (const name of runCache.keys()) if (!present.has(name)) runCache.delete(name);

  const runs = [];
  for (const name of names) {
    const filePath = path.join(RUNS_DIR, name);
    const stat = statSync(filePath, { throwIfNoEntry: false });
    if (!stat) continue;
    let cached = runCache.get(name);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      try {
        const id = name.slice(0, -".json".length);
        if (!RUN_ID.test(id)) throw new Error("unexpected file name");
        const run = JSON.parse(readFileSync(filePath, "utf8"));
        if (typeof run?.status !== "string") throw new Error("not a worker run");
        cached = { mtimeMs: stat.mtimeMs, size: stat.size, run: { ...run, run_id: id } };
        runCache.set(name, cached);
      } catch (error) {
        if (error.code !== "ENOENT") warnings.push(`Skipped worker run ${name}: ${error.message}`);
        continue;
      }
    }
    const { run } = cached;
    const died = run.status === "running" && !isAlive(run.pid);
    runs.push(died ? { ...run, status: "stopped" } : run);
  }
  return runs.sort((a, b) => parseTime(b.started_at) - parseTime(a.started_at));
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Deletes finished run files in RUNS_DIR. Never touches CLAUDE_DIR. */
export async function clearFinishedRuns() {
  const finished = loadRuns([]).filter((run) => run.status !== "running");
  if (!finished.length) return;
  const resolve = (dir) => {
    try {
      return realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  };
  if (isInside(resolve(CLAUDE_DIR), resolve(RUNS_DIR))) {
    throw new Error(`Refusing to delete: ${RUNS_DIR} is inside ${CLAUDE_DIR}.`);
  }
  await Promise.all(
    finished.flatMap(({ run_id: id }) =>
      [`${id}.json`, `${id}.json.tmp`].map((name) => rm(path.join(RUNS_DIR, name), { force: true })),
    ),
  );
}

// --- sessions -----------------------------------------------------------------------

function transcriptStatus(data, live) {
  if (!live) return "completed";
  if (live.mode === "worker") return "active";
  const working =
    Date.now() - data.updatedMs < RECENT_WRITE_MS ||
    data.stopReason === "tool_use" ||
    data.lastEventType === "user";
  return working ? "active" : "idle";
}

function fromTranscript(file, data, live, run) {
  const running = run?.status === "running";
  const updatedMs = data.updatedMs || file.mtimeMs;
  // Once the session has moved on (resumed by hand, say), the run no longer describes it.
  const settled = run && !running && !live && updatedMs <= parseTime(run.finished_at ?? run.updated_at) + RUN_SETTLE_MS;

  let status = running ? "active" : transcriptStatus(data, live);
  let activity = status === "idle" ? "Waiting for input" : data.activity;
  if (settled && (run.status === "error" || run.status === "stopped")) {
    status = run.status;
    // The transcript may end without a word about why the worker failed.
    activity = firstLine(run.result ?? "") || activity;
  }

  const cwd = data.cwd || file.project.replace(/-/g, "/");
  const mode = running
    ? "worker"
    : (live?.mode ?? (run ? "worker" : modeFromEntrypoint(data.entrypoint)));

  const startedAt = iso(data.startedMs || file.birthtimeMs || file.mtimeMs);
  const projectName = path.basename(cwd) || cwd;
  const { tokens } = data;
  return {
    id: file.id,
    session_id: file.id,
    source: run ? "merged" : "claude",
    mode,
    status,
    cwd,
    project_name: projectName,
    custom_title: data.title,
    title_preview:
      data.title || titleLine(data.firstPrompt || data.lastPrompt || run?.task_preview || "") || projectName,
    current_activity: activity,
    model: data.model || run?.model || "",
    effort: run?.effort ?? "",
    pid: live?.pid ?? (running ? run.pid : null),
    tmux: live?.tmux ?? "",
    started_at: startedAt,
    active_since: (running && run.started_at) || iso(live?.startedMs || undefined) || startedAt,
    updated_at: iso(updatedMs),
    latest_prompt: data.userPrompt || data.lastPrompt || run?.task_preview || "",
    latest_response: (settled && clip(String(run.result ?? ""), RESPONSE_CHARS)) || data.response,
    last_stop_reason: data.stopReason,
    last_event_type: data.lastEventType,
    tool_count: data.toolSteps.size,
    turn_count: data.turns,
    files_touched: [...data.files],
    tokens: { ...tokens, total: tokens.input + tokens.output + tokens.cache_read + tokens.cache_creation },
    thread: data.thread,
    thread_truncated: data.itemCount > data.thread.length,
    denied_tools: run?.denied_tools ?? [],
    resumed_from: run?.resumed_from ?? "",
    worker_run_id: run?.run_id ?? "",
  };
}

/** The same conversation shape as a transcript, from the little that a run file records. */
function runThread(run) {
  const thread = [];
  if (run.task_preview) thread.push({ id: 0, ts: run.started_at, kind: "user", text: run.task_preview });

  const steps = [];
  for (const [index, event] of (run.events ?? []).entries()) {
    const summary = String(event.summary ?? "");
    if (event.kind === "tool") {
      const [name, ...target] = summary.split(" ");
      steps.push({ id: String(index), ts: event.ts, name, target: target.join(" ") });
    } else if (event.kind === "error") {
      // Tool errors read "<tool>: <detail>" and follow the call they belong to.
      const step = steps.findLast(({ name }) => summary.startsWith(`${name}: `));
      if (step) Object.assign(step, { is_error: true, error: summary.slice(step.name.length + 2) });
    }
  }
  if (steps.length) {
    thread.push({
      id: 1,
      ts: steps[0].ts,
      kind: "tools",
      total: Math.max(steps.length, run.tool_count ?? 0),
      steps: steps.slice(-MAX_GROUP_STEPS),
    });
  }

  if (run.result) {
    thread.push({
      id: 2,
      ts: run.finished_at ?? run.updated_at,
      kind: "assistant",
      message_id: "",
      text: clip(String(run.result), ASSISTANT_TEXT_CHARS),
      ...(run.is_error && { is_error: true }),
    });
  }
  return thread;
}

/** A run without a transcript: still starting up, or failed before Claude created one. */
function fromRun(run) {
  const running = run.status === "running";
  const cwd = run.workdir ?? "";
  const projectName = path.basename(cwd) || cwd;
  return {
    id: `worker:${run.run_id}`,
    session_id: run.session_id ?? "",
    source: "claude-worker",
    mode: "worker",
    status: running ? "active" : run.status,
    cwd,
    project_name: projectName,
    custom_title: "",
    title_preview: titleLine(run.task_preview ?? "") || projectName,
    current_activity: run.current_activity ?? "",
    model: run.model ?? "",
    effort: run.effort ?? "",
    pid: running ? run.pid : null,
    tmux: "",
    started_at: run.started_at,
    active_since: run.started_at,
    updated_at: run.updated_at,
    latest_prompt: run.task_preview ?? "",
    latest_response: clip(String(run.result ?? ""), RESPONSE_CHARS),
    last_stop_reason: null,
    last_event_type: "",
    tool_count: run.tool_count ?? 0,
    turn_count: 1,
    files_touched: run.files_touched ?? [],
    tokens: { input: 0, output: 0, cache_read: 0, cache_creation: 0, total: 0 },
    thread: runThread(run),
    thread_truncated: false,
    denied_tools: run.denied_tools ?? [],
    resumed_from: run.resumed_from ?? "",
    worker_run_id: run.run_id,
  };
}

/** A live registered process that has not written a transcript: opened, but not prompted yet. */
function fromRegistry(entry, live) {
  const cwd = entry.cwd ?? "";
  const projectName = path.basename(cwd) || cwd;
  const startedAt = iso(live.startedMs || undefined);
  // `claude -p` never waits for input, so without a transcript it is still starting.
  const starting = live.mode === "worker";
  return {
    id: entry.sessionId,
    session_id: entry.sessionId,
    source: "claude",
    mode: live.mode,
    status: starting ? "active" : "idle",
    cwd,
    project_name: projectName,
    custom_title: "",
    title_preview: projectName,
    current_activity: starting ? "Starting..." : "Waiting for input",
    model: "",
    effort: "",
    pid: entry.pid,
    tmux: live.tmux,
    started_at: startedAt,
    active_since: startedAt,
    updated_at: startedAt,
    latest_prompt: "",
    latest_response: "",
    last_stop_reason: null,
    last_event_type: "",
    tool_count: 0,
    turn_count: 0,
    files_touched: [],
    tokens: { input: 0, output: 0, cache_read: 0, cache_creation: 0, total: 0 },
    thread: [],
    thread_truncated: false,
    denied_tools: [],
    resumed_from: "",
    worker_run_id: "",
  };
}

/** Drops the oldest thread items until the serialized session fits in one tool response. */
export function fitSession(session) {
  const { thread, ...rest } = session;
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value)) + 1;
  let room = MAX_SESSION_BYTES - bytes(rest);
  let start = thread.length;
  while (start > 0) {
    room -= bytes(thread[start - 1]);
    if (room < 0 && start < thread.length) break; // always keep the newest item
    start -= 1;
  }
  return { ...session, thread: thread.slice(start), thread_truncated: session.thread_truncated || start > 0 };
}

const STATUS_RANK = { active: 0, idle: 1 };

function compareSessions(a, b) {
  const rank = (session) => STATUS_RANK[session.status] ?? 2;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  // Active sessions update constantly; ordering them by start keeps rows from jumping around.
  const time = (session) => parseTime(session.status === "active" ? session.active_since : session.updated_at);
  return time(b) - time(a) || a.id.localeCompare(b.id);
}

/**
 * Known sessions, live ones first. "worker" mode looks further back for worker sessions, but the
 * result may still hold others, which the caller filters.
 * `selectedId` is always loaded, however slow it is and whatever the mode.
 */
export async function collectSessions({ selectedId, mode = "worker" } = {}) {
  const workersOnly = mode === "worker";
  const warnings = [];
  const files = listTranscripts(warnings);
  const allRuns = loadRuns(warnings);
  const runs = allRuns.filter((run) => !isIgnoredCwd(run.workdir));
  const registry = readRegistry(warnings);
  const newest = pickNewest(files, workersOnly);

  // Start parsing while ps runs; both take most of the first snapshot's time.
  const parsing = refreshTranscripts(newest);
  const deadline = Date.now() + PARSE_BUDGET_MS;
  const processes = await liveProcesses();
  if (scan.failed) warnings.push("Could not list processes, so some live sessions may show as done.");
  const live = bindKnownProcesses(processes, registry);

  const wanted = new Map(newest.map((file) => [file.id, file]));
  const liveIds = [...live].filter(([, item]) => !workersOnly || item.mode === "worker").map(([id]) => id);
  for (const id of [selectedId, ...liveIds, ...runs.map((run) => run.session_id)]) {
    const file = files.get(id);
    if (file) wanted.set(id, file);
  }
  const selectedFile = files.get(selectedId);
  if (selectedFile) await refreshTranscript(selectedFile);
  await withinBudget(
    Promise.all([parsing, refreshTranscripts([...wanted.values()])]),
    Math.max(0, deadline - Date.now()),
  );

  const keep = new Set([...wanted.values()].map((file) => file.path));
  for (const [filePath, entry] of cache) if (!keep.has(filePath) && !entry.pending) cache.delete(filePath);

  const ready = [...wanted.values()].filter((file) => cache.get(file.path)?.ready);
  bindByCwd(live, processes, registry, ready);

  const runBySession = new Map();
  for (const run of runs) {
    if (run.session_id && !runBySession.has(run.session_id)) runBySession.set(run.session_id, run);
  }

  const sessions = [];
  const empty = new Set();
  for (const file of ready) {
    const { data } = cache.get(file.path);
    if (data.messages > 0) sessions.push(fromTranscript(file, data, live.get(file.id), runBySession.get(file.id)));
    else empty.add(file.id);
  }
  for (const run of runs) {
    if (!files.has(run.session_id) || empty.has(run.session_id)) sessions.push(fromRun(run));
  }
  const loading = new Set();
  for (const file of wanted.values()) {
    const entry = cache.get(file.path);
    if (entry?.error) warnings.push(entry.error);
    else if (entry && !entry.ready) loading.add(file.id);
  }
  const shown = new Set(sessions.map((session) => session.session_id));
  for (const entry of registry.values()) {
    const bound = live.get(entry.sessionId);
    // bindKnownProcesses() leaves out entries whose pid now belongs to another program.
    if (bound?.pid !== entry.pid || shown.has(entry.sessionId) || loading.has(entry.sessionId)) continue;
    if (workersOnly && bound.mode !== "worker") continue;
    if (isIgnoredCwd(entry.cwd)) continue;
    sessions.push(fromRegistry(entry, bound));
  }

  return {
    sessions: sessions.sort(compareSessions),
    loadingCount: loading.size,
    // Counts ignored projects too, because clearFinishedRuns() deletes theirs as well.
    workerFinishedCount: allRuns.filter((run) => run.status !== "running").length,
    warnings,
  };
}
