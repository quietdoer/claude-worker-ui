import { App, applyDocumentTheme } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";

const POLL_MS = 2000;
// While the server is still reading older transcripts, ask again sooner.
const LOADING_POLL_MS = 400;
const CLOCK_MS = 1000;
const TOAST_MS = 3000;
const INLINE_HEIGHT = 640;
// Within this distance of the bottom, the conversation keeps following new messages.
const FOLLOW_PX = 60;
// An open tool group shows this many of its latest steps before "Show earlier".
const VISIBLE_STEPS = 12;
const SUMMARY_TOOL_NAMES = 4;
const MAX_MARKDOWN_DEPTH = 6;

type Status = "active" | "idle" | "completed" | "error" | "stopped";

interface SessionSummary {
  id: string;
  status: Status;
  cwd: string;
  project_name: string;
  title_preview: string;
  current_activity: string;
  model: string;
  updated_at: string;
}

interface Step {
  id: string;
  name: string;
  target: string;
  file_path?: string;
  is_error?: boolean;
  error?: string;
}

type ThreadItem = { id: number; ts: string } & (
  | { kind: "user"; text: string }
  | { kind: "tools"; total: number; steps: Step[] }
  | { kind: "assistant"; text: string; is_error?: boolean }
  | { kind: "system"; text: string; is_error?: boolean }
);
type ToolGroup = Extract<ThreadItem, { kind: "tools" }>;

interface Session extends SessionSummary {
  session_id: string;
  pid: number | null;
  tmux: string;
  tokens: { input: number; output: number; cache_read: number; cache_creation: number; total: number };
  files_touched: string[];
  denied_tools: string[];
  thread: ThreadItem[];
  thread_truncated: boolean;
}

interface Snapshot {
  sessions: SessionSummary[];
  selected_session: Session | null;
  summary: Record<Status | "total", number>;
  loading_count: number;
  warnings: string[];
}

const STATUS_LABEL: Record<Status, string> = {
  active: "Active",
  idle: "Idle",
  completed: "Done",
  error: "Error",
  stopped: "Stopped",
};

// --- DOM helpers. Session data is untrusted text: only ever set through textContent. ---

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

function setText(element: HTMLElement, text: string) {
  // Skipping no-op writes keeps the user's text selection alive across polls.
  if (element.textContent !== text) element.textContent = text;
}

function button(content: Node | string, className: string, onClick: () => void) {
  const element = h("button", className, content);
  element.type = "button";
  element.addEventListener("click", onClick);
  return element;
}

/** Stroked paths on a 16 × 16 grid. */
const ICONS = {
  spark:
    "M8 1.5v13M1.5 8h13M4.8 2.46 11.2 13.54M11.2 2.46 4.8 13.54M2.46 4.8 13.54 11.2M13.54 4.8 2.46 11.2",
  chevron: "M6 3.5 10.5 8 6 12.5",
  file:
    "M9 1.75H4.5A1.25 1.25 0 0 0 3.25 3v10a1.25 1.25 0 0 0 1.25 1.25h7A1.25 1.25 0 0 0 12.75 13V5.5L9 1.75Z" +
    "M9 1.75V5.5h3.75",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  sidebar:
    "M3.5 2.75h9A1.25 1.25 0 0 1 13.75 4v8a1.25 1.25 0 0 1-1.25 1.25h-9A1.25 1.25 0 0 1 2.25 12V4A1.25 1.25 0 0 1 3.5 2.75Z" +
    "M6.25 2.75v10.5",
  copy:
    "M6.5 5.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" +
    "M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2",
  terminal: "M3 4.5 6.5 8 3 11.5M8.5 12H13",
  search: "M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10.25 10.25l3.25 3.25",
  dot: "M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z",
};
type IconName = keyof typeof ICONS;

/** Decorative only: whatever holds the icon needs its own text or aria-label. */
function icon(name: IconName, size: number) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  const attributes = {
    class: `icon icon-${name}`,
    viewBox: "0 0 16 16",
    width: String(size),
    height: String(size),
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.6",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  };
  for (const [attribute, value] of Object.entries(attributes)) svg.setAttribute(attribute, value);
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function fileLink(label: string, path: string) {
  const element = button(label, "file-link", () => void openFile(path));
  element.title = path;
  return element;
}

let toastTimer = 0;
function toast(message: string) {
  const element = byId("toast");
  element.textContent = message;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (element.hidden = true), TOAST_MS);
}

// --- Formatting ---

function relativeTo(root: string, path: string) {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function age(iso: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const formatTokens = (count: number) => compactNumber.format(count).replace("K", "k");

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const joinDots = (...parts: (string | false)[]) => parts.filter(Boolean).join(" · ");
const statusLabel = (session: SessionSummary) => STATUS_LABEL[session.status] ?? session.status;
const isLive = (session: SessionSummary) => session.status === "active" || session.status === "idle";
const activityOf = (session: SessionSummary) => session.current_activity.replace(/^Thinking\.\.\.$/, "Thinking…");

// --- Markdown. Builds DOM nodes directly; there is no HTML parsing step to escape for. ---

const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})/; // ```code``` on one line is inline code, not a fence
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/;
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const INLINE = /``(.+?)``|`([^`\n]+)`|\*\*(?=[^\s*])(.+?)(?<=[^\s*])\*\*/gs;

function renderInline(text: string): (Node | string)[] {
  const nodes: (Node | string)[] = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    nodes.push(text.slice(end, match.index));
    const [whole, doubleCode, code, bold] = match;
    nodes.push(bold ? h("strong", "", ...renderInline(bold)) : h("code", "", (doubleCode ?? code).trim()));
    end = match.index + whole.length;
  }
  nodes.push(text.slice(end));
  return nodes;
}

const isTable = (lines: string[], index: number) =>
  lines[index].includes("|") && (lines[index + 1]?.includes("|") ?? false) && TABLE_DIVIDER.test(lines[index + 1]);

const startsBlock = (lines: string[], index: number) =>
  [FENCE, HEADING, RULE, QUOTE, LIST_ITEM].some((pattern) => pattern.test(lines[index])) || isTable(lines, index);

const indentOf = (line: string) => line.length - line.trimStart().length;

/** Each renderer takes the block starting at `start` and returns the index just after it. */
type BlockResult = [node: Node, next: number];

function renderFence(lines: string[], start: number): BlockResult {
  const fence = FENCE.exec(lines[start])![1];
  let end = start + 1;
  while (end < lines.length && !lines[end].trim().startsWith(fence)) end += 1;
  return [h("pre", "", h("code", "", lines.slice(start + 1, end).join("\n"))), end + 1];
}

function renderTable(lines: string[], start: number): BlockResult {
  const row = (line: string, tag: "th" | "td") =>
    h(
      "tr",
      "",
      ...line
        .trim()
        .replace(/^\||\|$/g, "")
        .split(/(?<!\\)\|/)
        .map((cell) => h(tag, "", ...renderInline(cell.trim().replaceAll("\\|", "|")))),
    );
  let end = start + 2;
  while (end < lines.length && lines[end].includes("|")) end += 1;
  const body = lines.slice(start + 2, end).map((line) => row(line, "td"));
  const table = h("table", "", h("thead", "", row(lines[start], "th")), h("tbody", "", ...body));
  return [h("div", "table-scroll", table), end];
}

function renderQuote(lines: string[], start: number, depth: number): BlockResult {
  let end = start;
  while (end < lines.length && QUOTE.test(lines[end])) end += 1;
  const inner = lines.slice(start, end).map((line) => line.replace(QUOTE, ""));
  return [h("blockquote", "", ...renderBlocks(inner, depth + 1)), end];
}

function renderList(lines: string[], start: number, depth: number): BlockResult {
  const [, firstIndent, firstMarker] = LIST_ITEM.exec(lines[start])!;
  const indent = firstIndent.length;
  const ordered = /\d/.test(firstMarker);
  const list = h(ordered ? "ol" : "ul");
  if (ordered) (list as HTMLOListElement).start = parseInt(firstMarker, 10);

  let index = start;
  while (index < lines.length) {
    const item = LIST_ITEM.exec(lines[index]);
    if (!item || item[1].length > indent + 1 || /\d/.test(item[2]) !== ordered) break;
    const contentIndent = lines[index].length - item[3].length;
    const body = [item[3]];
    index += 1;
    while (index < lines.length) {
      const line = lines[index];
      const nested = indentOf(line) > indent + 1;
      if (!line.trim()) {
        // A blank line stays inside the item only if indented content follows it.
        const next = lines.slice(index).find((candidate) => candidate.trim());
        if (!next || indentOf(next) <= indent + 1) break;
      } else if (!nested && startsBlock(lines, index)) break;
      body.push(line.slice(Math.min(indentOf(line), contentIndent)));
      index += 1;
    }
    list.append(h("li", "", ...renderBlocks(body, depth + 1)));
    // Skip blank lines between items, but leave them if the list is over.
    let next = index;
    while (next < lines.length && !lines[next].trim()) next += 1;
    if (next < lines.length && LIST_ITEM.test(lines[next])) index = next;
  }
  return [list, index];
}

function renderParagraph(lines: string[], start: number): BlockResult {
  let end = start + 1;
  while (end < lines.length && lines[end].trim() && !startsBlock(lines, end)) end += 1;
  return [h("p", "", ...renderInline(lines.slice(start, end).join("\n"))), end];
}

function renderHeading(line: string) {
  const [, marks, text] = HEADING.exec(line)!;
  const tag = marks.length <= 2 ? "h3" : "h4";
  return h(tag, marks.length === 1 ? "large" : "", ...renderInline(text));
}

const renderMarkdown = (text: string) => renderBlocks(text.split("\n"), 0);

function renderBlocks(lines: string[], depth: number): Node[] {
  // Deeply nested quotes or lists would overflow the stack; show them as plain text.
  if (depth > MAX_MARKDOWN_DEPTH) return [h("p", "", lines.join("\n"))];
  const nodes: Node[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    let result: BlockResult;
    if (FENCE.test(line)) result = renderFence(lines, index);
    else if (HEADING.test(line)) result = [renderHeading(line), index + 1];
    else if (RULE.test(line)) result = [h("hr"), index + 1];
    else if (QUOTE.test(line)) result = renderQuote(lines, index, depth);
    else if (LIST_ITEM.test(line)) result = renderList(lines, index, depth);
    else if (isTable(lines, index)) result = renderTable(lines, index);
    else result = renderParagraph(lines, index);
    nodes.push(result[0]);
    index = result[1];
  }
  return nodes;
}

// --- State ---

let data: Snapshot | null = null;
let selectedId: string | undefined;
// Until the user picks a session, the panel follows whichever one is active.
let pinned = false;
let openTray: "files" | "info" | null = null;
let busy = false;
let latestCall = 0;

// --- Session list ---

/** What a working session is doing; for the rest, where it ran. */
function rowLine(session: SessionSummary) {
  if (session.status === "active") return activityOf(session) || session.project_name;
  return joinDots(session.project_name, session.status === "idle" && activityOf(session));
}

function createRow(id: string) {
  const dot = h("span", "dot");
  const title = h("span", "session-title");
  const time = h("span", "session-time");
  const line = h("span", "session-line");
  const control = button("", "session", () => select(id));
  control.append(dot, title, time, line);

  return {
    item: h("li", "", control),
    tick: (session: SessionSummary) => setText(time, age(session.updated_at)),
    update(session: SessionSummary) {
      control.className = `session ${session.status}`;
      control.title = `${session.title_preview}\n${statusLabel(session)} · ${session.cwd}`;
      control.setAttribute("aria-current", String(session.id === selectedId));
      setText(title, session.title_preview);
      setText(time, age(session.updated_at));
      setText(line, rowLine(session));
    },
  };
}

const rows = new Map<string, ReturnType<typeof createRow>>();
const runningLabel = h("li", "sessions-label", "Running");
const recentLabel = h("li", "sessions-label", "Recent");

function renderSessions(sessions: SessionSummary[]) {
  const list = byId("sessions");
  const ids = new Set(sessions.map((session) => session.id));
  for (const [id, row] of rows) {
    if (!ids.has(id)) {
      row.item.remove();
      rows.delete(id);
    }
  }
  const items = sessions.map((session) => {
    let row = rows.get(session.id);
    if (!row) {
      row = createRow(session.id);
      rows.set(session.id, row);
    }
    row.update(session);
    return row.item;
  });

  // The server lists live sessions first. Label the two parts only when both exist.
  const liveCount = sessions.filter(isLive).length;
  if (liveCount > 0 && liveCount < sessions.length) {
    items.splice(liveCount, 0, recentLabel);
    items.unshift(runningLabel);
  } else {
    runningLabel.remove();
    recentLabel.remove();
  }
  items.forEach((item, index) => {
    if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
  });
}

function setDrawer(open: boolean) {
  document.body.classList.toggle("drawer-open", open);
  byId("drawer").setAttribute("aria-expanded", String(open));
}

// --- Session header and trays ---

function renderBar(session: Session | null) {
  setText(byId("name"), session?.project_name ?? "");
  byId("name").title = session?.title_preview ?? "";

  const status = byId("status");
  status.hidden = !session || !(isLive(session) || session.status === "error");
  status.className = `bar-status ${session?.status ?? ""}`;
  setText(status, session ? statusLabel(session) : "");

  const fileCount = session?.files_touched.length ?? 0;
  byId("files-toggle").hidden = fileCount === 0;
  setText(byId("files-count"), plural(fileCount, "file"));
  byId("info-toggle").hidden = !session;
  // Denied tools are listed in the details; color the button so they are not missed.
  byId("info-toggle").classList.toggle("warning", Boolean(session?.denied_tools.length));

  for (const tray of ["files", "info"] as const) {
    const open = openTray === tray && session !== null && !(tray === "files" && fileCount === 0);
    byId(tray).hidden = !open;
    byId(`${tray}-toggle`).setAttribute("aria-expanded", String(open));
  }
}

let filesKey = "";
function renderFiles(session: Session) {
  const key = [session.cwd, ...session.files_touched].join("\n");
  if (key === filesKey) return;
  filesKey = key;
  byId("files").replaceChildren(
    ...session.files_touched.map((path) => fileLink(relativeTo(session.cwd, path), path)),
  );
}

let infoKey = "";
function renderInfo(session: Session) {
  const { input, output, cache_read, cache_creation, total } = session.tokens;
  const exact = (count: number) => count.toLocaleString("en");
  const fields: [label: string, value: string, className?: string][] = [
    ["Model", session.model],
    [
      "Tokens",
      total
        ? `${formatTokens(total)} (in ${exact(input)}, out ${exact(output)}, cache read ${exact(cache_read)}, cache write ${exact(cache_creation)})`
        : "",
    ],
    ["Session ID", session.session_id || "Not available yet"],
    ["Directory", session.cwd],
    ["PID", session.pid ? joinDots(String(session.pid), session.tmux && `tmux ${session.tmux}`) : ""],
    ["Denied tools", session.denied_tools.join(", "), "warning"],
  ];
  const key = JSON.stringify(fields);
  if (key === infoKey) return; // a rebuild would drop the user's text selection
  infoKey = key;

  const list = h("dl", "info");
  for (const [label, value, className] of fields) {
    if (!value) continue;
    const text = h("span", "", value);
    const cell = h("dd", className, text);
    if (label === "Session ID" && session.session_id) {
      const copy = button(icon("copy", 13), "ghost icon-button", () => void copyText(text));
      copy.title = "Copy session ID";
      copy.setAttribute("aria-label", copy.title);
      cell.append(copy);
    }
    list.append(h("dt", "", label), cell);
  }
  byId("info").replaceChildren(list);
}

// --- Conversation. Items are patched by id, so scroll, selection and open groups survive polls. ---

const blocks = new Map<number, { key: string; node: HTMLElement }>();
const groupChoices = new Map<number, boolean>(); // tool groups the user opened or closed
const expanded = new Set<number>(); // items the user asked to see in full
let threadSession = "";

const truncatedNote = h("p", "notice", "Earlier messages are not shown");
const emptyNote = h("p", "notice", "No messages yet");
const statusText = h("span");
const statusLine = h("p", "thread-status", icon("spark", 15), statusText);

/** The whole prompt is always rendered. CSS clamps its height, so Markdown is never cut mid-syntax. */
function renderUser(id: number, text: string) {
  const toggle = button("", "more", () => {
    const collapsing = expanded.delete(id);
    if (!collapsing) expanded.add(id);
    paint();
    // Collapsing a long prompt can leave the reader far below it.
    if (collapsing) node.scrollIntoView({ block: "nearest" });
  });
  const node = h("div", "msg-user", h("div", "msg-user-body prose", ...renderMarkdown(text)), toggle);
  const paint = () => {
    node.classList.toggle("clamped", !expanded.has(id));
    toggle.textContent = expanded.has(id) ? "Show less" : "Show more";
  };
  paint();
  return node;
}

/** Marks clamped prompts that fit anyway, which need no toggle. Measures, so call it after insertion. */
function markShortPrompts(root: HTMLElement) {
  for (const prompt of root.querySelectorAll(".msg-user.clamped")) {
    const body = prompt.querySelector(".msg-user-body")!;
    prompt.classList.toggle("short", body.scrollHeight <= body.clientHeight + 1);
  }
}

// mcp__github__create_issue reads better as "github: create_issue".
const toolName = (name: string) => name.replace(/^mcp__(.+?)__/, "$1: ");

function summarizeGroup({ total, steps }: ToolGroup) {
  if (total === 1) return `${toolName(steps[0].name)} ${steps[0].target}`.trim();
  const names = [...new Set(steps.map((step) => toolName(step.name)))];
  const more = names.length - SUMMARY_TOOL_NAMES;
  const shown = names.slice(0, SUMMARY_TOOL_NAMES).join(", ");
  return `Used ${total} tools · ${shown}${more > 0 ? ` +${more}` : ""}`;
}

const STEP_ICONS = new Map<string, IconName>([
  ["Read", "file"],
  ["Edit", "file"],
  ["MultiEdit", "file"],
  ["Write", "file"],
  ["NotebookEdit", "file"],
  ["Bash", "terminal"],
  ["Grep", "search"],
  ["Glob", "search"],
]);

function renderStep(step: Step) {
  const target = h("span", "step-target", step.file_path ? fileLink(step.target, step.file_path) : step.target);
  target.title = step.target;
  const mark = icon(STEP_ICONS.get(step.name) ?? "dot", 13);
  const node = h("li", "step", mark, h("span", "step-name", toolName(step.name)), target);
  if (step.is_error) node.append(h("span", "step-error", step.error ?? "Failed"));
  return node;
}

function renderGroup(group: ToolGroup, running: boolean) {
  const list = h("ol", "steps");
  const fill = () => {
    const hidden = expanded.has(group.id) ? 0 : Math.max(0, group.steps.length - VISIBLE_STEPS);
    list.replaceChildren(...group.steps.slice(hidden).map(renderStep));
    if (hidden) {
      const show = () => {
        expanded.add(group.id);
        fill();
      };
      list.prepend(h("li", "", button(`Show ${plural(hidden, "earlier step")}`, "more", show)));
    } else if (group.total > group.steps.length) {
      list.prepend(h("li", "", `${plural(group.total - group.steps.length, "older step")} not shown`));
    }
  };
  fill();

  const summary = h("summary", "", icon("chevron", 13), h("span", "tool-summary", summarizeGroup(group)));
  const failed = group.steps.filter((step) => step.is_error).length;
  if (failed) summary.append(h("span", "failed-count", `${failed} failed`));
  const node = h("details", "tool-group", summary, list);
  node.open = groupChoices.get(group.id) ?? running;
  // Fires before the toggle, for mouse and keyboard alike.
  summary.addEventListener("click", () => groupChoices.set(group.id, !node.open));
  return node;
}

function renderItem(item: ThreadItem, running: boolean): HTMLElement {
  switch (item.kind) {
    case "user":
      return renderUser(item.id, item.text);
    case "tools":
      return renderGroup(item, running);
    case "assistant":
      return h("div", item.is_error ? "prose failed" : "prose", ...renderMarkdown(item.text));
    case "system":
      return h("p", item.is_error ? "notice failed" : "notice", item.text);
  }
}

const describeStatus = (session: Session) =>
  isLive(session) ? activityOf(session) : joinDots(statusLabel(session), activityOf(session));

function renderThread(session: Session) {
  const root = byId("thread");
  const scroll = byId("scroll");
  const switched = threadSession !== session.id;
  if (switched) {
    threadSession = session.id;
    blocks.clear();
    groupChoices.clear();
    expanded.clear();
    root.replaceChildren();
  }
  const following = switched || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < FOLLOW_PX;

  const { thread } = session;
  const ids = new Set(thread.map((item) => item.id));
  for (const [id, block] of blocks) {
    if (!ids.has(id)) {
      block.node.remove();
      blocks.delete(id);
    }
  }
  const nodes = thread.map((item, index) => {
    const running = item.kind === "tools" && session.status === "active" && index === thread.length - 1;
    const key = `${running}${JSON.stringify(item)}`;
    const known = blocks.get(item.id);
    if (known?.key === key) return known.node;
    const node = renderItem(item, running);
    known?.node.replaceWith(node);
    blocks.set(item.id, { key, node });
    return node;
  });

  statusLine.className = `thread-status ${session.status}`;
  setText(statusText, describeStatus(session));

  const children: HTMLElement[] = [
    ...(session.thread_truncated ? [truncatedNote] : []),
    ...(thread.length ? nodes : [emptyNote]),
    ...(session.status === "completed" ? [] : [statusLine]),
  ];
  for (const note of [truncatedNote, emptyNote, statusLine]) if (!children.includes(note)) note.remove();
  children.forEach((node, index) => {
    if (root.children[index] !== node) root.insertBefore(node, root.children[index] ?? null);
  });

  markShortPrompts(root); // before scrolling, because it changes the height
  if (following) scroll.scrollTop = scroll.scrollHeight;
}

// --- Rendering ---

function render() {
  if (!data) return;
  const { selected_session: selected, summary } = data;
  renderSessions(data.sessions);
  byId("running-count").hidden = summary.active === 0;
  setText(byId("running-count"), `${summary.active} running`);

  renderBar(selected);
  byId("empty").hidden = selected !== null;
  setText(
    byId("empty"),
    data.loading_count ? "Loading sessions…" : "No tasks yet. Work sent to Claude will show up here.",
  );
  byId("thread").hidden = selected === null;
  if (!selected) return;
  renderFiles(selected);
  renderInfo(selected);
  renderThread(selected);
}

let loadingTimer = 0;
function applySnapshot(next: Snapshot) {
  data = next;
  const actual = next.selected_session?.id;
  if (actual !== selectedId) pinned = false; // the picked session no longer exists
  selectedId = actual;
  render();
  showBanner(next.warnings.join("\n"));
  clearTimeout(loadingTimer);
  if (next.loading_count) loadingTimer = window.setTimeout(() => !busy && void refresh(), LOADING_POLL_MS);
}

function showBanner(message: string) {
  const banner = byId("banner");
  setText(banner, message);
  banner.hidden = !message;
}

function toggleTray(tray: "files" | "info") {
  openTray = openTray === tray ? null : tray;
  setDrawer(false);
  if (data) renderBar(data.selected_session);
}

// --- Host connection ---

const app = new App(
  { name: "claude-worker-ui", version: "0.2.0" },
  {},
  // The layout fills the viewport, so measuring content height would be circular.
  { autoResize: false },
);

type ToolResult = Awaited<ReturnType<typeof app.callServerTool>>;

function textOf(result: ToolResult) {
  return (result.content ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

async function refresh() {
  const id = ++latestCall;
  busy = true;
  const selected = data?.selected_session;
  const keep = pinned || (selected?.id === selectedId && selected?.status === "active");
  try {
    const result = await app.callServerTool({
      name: "list_sessions",
      arguments: keep && selectedId ? { selected_id: selectedId } : {},
    });
    if (result.isError) throw new Error(textOf(result) || "list_sessions failed");
    // A newer call has started, so this answer may be for an old selection.
    if (id === latestCall) applySnapshot(result.structuredContent as unknown as Snapshot);
  } catch (error) {
    showBanner(`Could not update: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (id === latestCall) busy = false;
  }
}

function select(id: string) {
  selectedId = id;
  pinned = true;
  setDrawer(false);
  if (data) renderSessions(data.sessions); // highlight now, the conversation follows
  void refresh();
}

async function openFile(path: string) {
  const uri = `file://${encodeURI(path).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
  try {
    // Antigravity extension, not part of the typed MCP Apps protocol.
    const result = await (app as any).request(
      { method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri } },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (result.isError) toast("The host could not open this file.");
  } catch {
    toast("This host cannot open files from the panel."); // e.g. -32601 method not found
  }
}

async function copyText(source: HTMLElement) {
  try {
    await navigator.clipboard.writeText(source.textContent ?? "");
    toast("Session ID copied");
  } catch {
    // Clipboard is blocked in the iframe: select the text so the user can copy it.
    window.getSelection()?.selectAllChildren(source);
    toast(document.execCommand("copy") ? "Session ID copied" : "Selected. Press ⌘C to copy.");
  }
}

function applyHostContext(context: ReturnType<typeof app.getHostContext>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  // Only the font: the host's colors would replace Claude's warm palette with cool grays.
  const font = context?.styles?.variables?.["--font-sans"];
  if (font) document.documentElement.style.setProperty("--font-sans", font);
}

// Handlers go on before connect(): the host may send these right after the handshake.
app.ontoolinput = (params) => {
  const id = params.arguments?.session_id;
  if (typeof id === "string") select(id);
};

app.ontoolresult = (result) => {
  if (result.isError) {
    showBanner(textOf(result as ToolResult) || "Could not load sessions");
  } else if (result.structuredContent) {
    latestCall += 1; // drop any older answer still in flight
    busy = false;
    applySnapshot(result.structuredContent as unknown as Snapshot);
  }
};

app.onhostcontextchanged = applyHostContext;

const timers = [
  window.setInterval(() => {
    if (!busy && !document.hidden) void refresh();
  }, POLL_MS),
  window.setInterval(() => {
    for (const session of data?.sessions ?? []) rows.get(session.id)?.tick(session);
  }, CLOCK_MS),
];

app.onteardown = async () => {
  timers.forEach((timer) => clearInterval(timer));
  clearTimeout(loadingTimer);
  return {};
};

byId("brand").prepend(icon("spark", 15));
byId("drawer").append(icon("sidebar", 15));
byId("files-toggle").prepend(icon("file", 14));
byId("info-toggle").append(icon("more", 15));

byId("drawer").addEventListener("click", () => setDrawer(true)); // the open rail covers this button
byId("scrim").addEventListener("click", () => setDrawer(false));
byId("files-toggle").addEventListener("click", () => toggleTray("files"));
byId("info-toggle").addEventListener("click", () => toggleTray("info"));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setDrawer(false);
});
document.addEventListener("visibilitychange", () => {
  if (!busy && !document.hidden) void refresh();
});

async function start() {
  busy = true; // no polling until the handshake is done
  await app.connect();
  busy = false;
  const context = app.getHostContext();
  applyHostContext(context);
  if (context?.displayMode === "inline") void app.sendSizeChanged({ height: INLINE_HEIGHT });
  await refresh();
}

start().catch((error) => {
  byId("empty").textContent = "Could not connect to Antigravity.";
  showBanner(error instanceof Error ? error.message : String(error));
});
