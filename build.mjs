// Builds the two files the plugin needs at runtime, so it runs without node_modules:
//   dist/app.html    the panel, self-contained because the host's CSP blocks external assets
//   dist/server.mjs  the MCP server with its dependencies inlined
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

async function bundle(entry, options) {
  const result = await build({
    entryPoints: [path(entry)],
    bundle: true,
    write: false,
    charset: "utf8",
    logLevel: "warning",
    ...options,
  });
  return result.outputFiles[0].text;
}

function inject(html, marker, content) {
  if (html.split(marker).length !== 2) {
    throw new Error(`ui/index.html must contain ${marker} exactly once`);
  }
  // A replacer function keeps "$&" and similar sequences in the bundle literal.
  return html.replace(marker, () => content);
}

async function buildApp() {
  const js = await bundle("ui/app.ts", {
    platform: "browser",
    format: "iife",
    target: "es2022",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const css = await bundle("ui/styles.css", { minify: true });
  // These sequences inside a string literal would end or corrupt the inline <script>.
  const safeJs = js.replace(/<(?=\/script|!--)/gi, "\\x3C");
  const template = await readFile(path("ui/index.html"), "utf8");
  return inject(inject(template, "/*__STYLES__*/", css), "/*__SCRIPT__*/", safeJs);
}

const buildServer = () =>
  bundle("server/index.mjs", {
    platform: "node",
    format: "esm",
    target: "node20",
    // CommonJS dependencies call require() for Node built-ins, which ESM output lacks.
    banner: {
      js: 'import { createRequire as __cwmCreateRequire } from "node:module"; const require = __cwmCreateRequire(import.meta.url);',
    },
  });

await mkdir(path("dist"), { recursive: true });
for (const [file, content] of [
  ["dist/app.html", await buildApp()],
  ["dist/server.mjs", await buildServer()],
]) {
  await writeFile(path(file), content);
  console.log(`${file} ${(Buffer.byteLength(content) / 1024).toFixed(1)} KiB`);
}
