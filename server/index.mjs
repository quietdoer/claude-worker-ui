// MCP server for the Claude CLI dashboard. stdout carries the protocol; log to stderr only.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The low-level Server passes `_meta` on tools and resources through untouched.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { CLAUDE_DIR, RUNS_DIR, clearFinishedRuns, collectSessions, fitSession } from "./sessions.mjs";

// Resolves to the same file from server/index.mjs and from the bundled dist/server.mjs.
const APP_HTML =
  process.env.CLAUDE_WORKER_APP_HTML || fileURLToPath(new URL("../dist/app.html", import.meta.url));

const RESOURCE_URI = "ui://claude-worker-ui/app.html";
const RESOURCE_MIME = "text/html;profile=mcp-app";
const RESOURCE_META = { ui: { prefersBorder: false } };

const MODES = ["all", "live", "worker", "interactive", "managed"];
const DEFAULT_MODE = "worker";
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const TEXT_SESSIONS = 5;
const TEXT_FILES = 10;
const TEXT_CHARS = 600;

// --- dashboard payload --------------------------------------------------------------

const isLive = (session) => session.status === "active" || session.status === "idle";

function matchesMode(session, mode) {
  if (mode === "all") return true;
  return mode === "live" ? isLive(session) : session.mode === mode;
}

const matchesProject = (session, project) =>
  !project || session.cwd === project || session.project_name === project;

const compactSession = (session) => ({
  id: session.id,
  mode: session.mode,
  status: session.status,
  cwd: session.cwd,
  project_name: session.project_name,
  custom_title: session.custom_title,
  title_preview: session.title_preview,
  current_activity: session.current_activity,
  model: session.model,
  tool_count: session.tool_count,
  tokens_total: session.tokens.total,
  active_since: session.active_since,
  updated_at: session.updated_at,
});

function listProjects(sessions) {
  const projects = new Map();
  for (const { cwd, project_name: name } of sessions) {
    const project = projects.get(cwd) ?? { cwd, name, count: 0 };
    project.count += 1;
    projects.set(cwd, project);
  }
  return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name) || a.cwd.localeCompare(b.cwd));
}

async function snapshot({ selectedId, mode = DEFAULT_MODE, project = "", limit = DEFAULT_LIMIT } = {}) {
  const { sessions, loadingCount, workerFinishedCount, warnings } = await collectSessions({ selectedId, mode });
  const inMode = sessions.filter((session) => matchesMode(session, mode));
  const visible = inMode.filter((session) => matchesProject(session, project));
  const summary = { total: visible.length, active: 0, idle: 0, completed: 0, error: 0, stopped: 0 };
  for (const { status } of visible) if (Object.hasOwn(summary, status)) summary[status] += 1;
  // An explicit selection stays open even after it drops out of the filter.
  const selected = sessions.find((session) => session.id === selectedId) ?? visible[0];
  return {
    sessions: visible.slice(0, limit).map(compactSession),
    selected_session: selected ? fitSession(selected) : null,
    projects: listProjects(inMode),
    mode,
    summary,
    worker_finished_count: workerFinishedCount,
    loading_count: loadingCount,
    warnings,
    claude_dir: CLAUDE_DIR,
    runs_dir: RUNS_DIR,
    fetched_at: new Date().toISOString(),
  };
}

function countsText({ mode, summary }) {
  const { total, active, idle, completed, error, stopped } = summary;
  const label = mode === "all" ? "Claude CLI" : `Claude CLI ${mode}`;
  return `${total} ${label} sessions: ${active} active, ${idle} idle, ${completed} done, ${error} failed, ${stopped} stopped.`;
}

const excerpt = (text) => (text.length > TEXT_CHARS ? `${text.slice(0, TEXT_CHARS)}…` : text);

function describe(data, requestedId) {
  const { sessions, selected_session: selected } = data;
  const lines = [countsText(data)];
  if (data.loading_count) lines.push(`${data.loading_count} more sessions are still loading.`);
  lines.push(...data.warnings);
  for (const session of sessions.slice(0, TEXT_SESSIONS)) {
    lines.push(
      `- ${session.id} [${session.status}, ${session.mode}] ${session.project_name}, "${session.title_preview}": ${session.current_activity}`,
    );
  }
  if (requestedId && requestedId !== selected?.id) lines.push(`Session ${requestedId} was not found.`);
  if (!selected) {
    lines.push("No session matches.");
    return lines.join("\n");
  }
  const files = selected.files_touched;
  lines.push(
    `Selected ${selected.id} in ${selected.cwd}: ${selected.model || "unknown model"}, ` +
      `${selected.tool_count} tool calls, ${selected.tokens.total} tokens, updated ${selected.updated_at}.`,
  );
  if (files.length) {
    const names = files.slice(-TEXT_FILES).map((file) => path.relative(selected.cwd, file));
    lines.push(`Files touched (${files.length}, latest last): ${names.join(", ")}`);
  }
  if (selected.latest_prompt) lines.push(`Latest prompt: ${excerpt(selected.latest_prompt)}`);
  if (selected.latest_response) lines.push(`Latest response: ${excerpt(selected.latest_response)}`);
  return lines.join("\n");
}

const toolResult = (data, text = countsText(data)) => ({
  content: [{ type: "text", text }],
  structuredContent: data,
});

// --- tools --------------------------------------------------------------------------

const idArg = z.string().max(200).optional();
const filterArgs = { mode: z.enum(MODES).optional(), project: z.string().max(4096).optional() };
const idSchema = { type: "string", maxLength: 200 };
const filterSchema = {
  mode: {
    type: "string",
    enum: MODES,
    default: DEFAULT_MODE,
    description: "Which sessions to list. The default, worker, means tasks sent to Claude with `claude -p`.",
  },
  project: { type: "string", description: "Only sessions in this working directory (full path or folder name)." },
};
const APP_ONLY = { ui: { visibility: ["app"] } };

const TOOLS = [
  {
    definition: {
      name: "open_claude_workers",
      title: "Claude CLI",
      description:
        "Open the Claude Worker UI panel showing live and recent tasks sent to local Claude Code workers. Set mode to list other sessions.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { ...idSchema, description: "Session to select when the panel opens." },
          ...filterSchema,
        },
      },
      _meta: {
        ui: { resourceUri: RESOURCE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "Claude CLI" },
            { type: "global", title: "Claude CLI" },
          ],
        },
      },
    },
    args: z.object({ session_id: idArg, ...filterArgs }),
    async run({ session_id, mode, project }) {
      const data = await snapshot({ selectedId: session_id, mode, project });
      return toolResult(data, describe(data, session_id));
    },
  },
  {
    definition: {
      name: "list_sessions",
      description: "Return session summaries plus the full state of one selected session.",
      inputSchema: {
        type: "object",
        properties: {
          selected_id: idSchema,
          ...filterSchema,
          limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
        },
      },
      _meta: APP_ONLY,
    },
    args: z.object({
      selected_id: idArg,
      ...filterArgs,
      limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
    }),
    async run({ selected_id, mode, project, limit }) {
      return toolResult(await snapshot({ selectedId: selected_id, mode, project, limit }));
    },
  },
  {
    definition: {
      name: "clear_finished_runs",
      description:
        "Delete finished claude-worker run records. Claude's own session history in ~/.claude is never touched.",
      inputSchema: { type: "object", properties: {} },
      _meta: APP_ONLY,
    },
    args: z.object({}),
    async run() {
      await clearFinishedRuns();
      return toolResult(await snapshot());
    },
  },
];

// --- protocol -----------------------------------------------------------------------

const server = new Server(
  { name: "claude-worker-ui", version: "0.2.0" },
  { capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map((tool) => tool.definition),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const tool = TOOLS.find(({ definition }) => definition.name === params.name);
  if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${params.name}`);
  const parsed = tool.args.safeParse(params.arguments ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new McpError(ErrorCode.InvalidParams, issues.join("; "));
  }
  try {
    return await tool.run(parsed.data);
  } catch (error) {
    console.error(`${params.name} failed:`, error);
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: RESOURCE_URI,
      name: "Claude CLI",
      description: "Live dashboard for local Claude Code CLI sessions.",
      mimeType: RESOURCE_MIME,
      _meta: RESOURCE_META,
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
  if (params.uri !== RESOURCE_URI) {
    throw new McpError(ErrorCode.InvalidParams, `Unknown resource: ${params.uri}`);
  }
  let text;
  try {
    // Read on every request so a rebuild shows up without restarting the server.
    text = await readFile(APP_HTML, "utf8");
  } catch (error) {
    throw new McpError(
      ErrorCode.InternalError,
      `Cannot read ${APP_HTML} (${error.code}). Run "npm run build" in the plugin directory.`,
    );
  }
  return { contents: [{ uri: RESOURCE_URI, mimeType: RESOURCE_MIME, text, _meta: RESOURCE_META }] };
});

await server.connect(new StdioServerTransport());
// Fill the transcript cache now, so the panel's first request finds it warm.
collectSessions().catch((error) => console.error("warm-up failed:", error));
