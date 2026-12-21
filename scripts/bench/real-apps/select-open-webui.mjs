#!/usr/bin/env node
// Deterministic file selection for the Open WebUI v0.11.3 fixture (docs/design/benchmark-pre-fix-commits.md, section 4).
//
//   node scripts/bench/real-apps/select-open-webui.mjs <clone-dir> [--out scripts/bench/real-apps/open-webui.scope.txt]
//
// Reads the pre-fix tree as text and never sees a fix diff. A file is in scope when it is an entry point:
//   (a) it registers an HTTP route, a WebSocket or a Socket.IO handler (backend), or
//   (b) a file of kind (a) imports it and it handles request data: auth, permissions, files, URLs, regular expressions,
//       code execution, recurrence rules, tokens (at least SINK_MIN sink keywords), or
//   (c) it renders untrusted data in the browser: {@html}, innerHTML, link href, markdown or document preview.
// Candidates are ranked by (route count + sink keyword count), ties by path, and cut at one fixed cap per group (GROUP_CAP, scope rule v2). No hand picks.
import { fileURLToPath } from "node:url";
import { isMain } from "../lib.mjs";
import { GROUP_CAP, count, emit, parseSelectArgs, read, topN, walk } from "./select-lib.mjs";

export const RULE = "open-webui-v2 (routes + request-handling helpers + browser renderers; cap 75 per group, 2 groups, at most 150 files)";
export const BACKEND_CAP = GROUP_CAP;
export const FRONTEND_CAP = GROUP_CAP;
export const SINK_MIN = 3;

const SKIP_DIRS = new Set(["node_modules", "build", "dist", ".svelte-kit", "docs", "test", "tests", "__tests__", "cypress", "i18n", "static", "assets", "migrations", "data", "scripts", ".github", "docker"]);
const SKIP_FILE = /(^|\/)(package-lock\.json|uv\.lock|pnpm-lock\.yaml|yarn\.lock|CHANGELOG\.md)$|\.(test|spec)\.|\.min\.|\.(png|jpe?g|gif|svg|ico|woff2?|ttf|pdf|zip|lock|map|json|md)$/i;
const skip = (rel, isDir) => {
  const name = rel.split("/").pop();
  // The ORM layer (backend/open_webui/models) stores data and takes no request: not an entry point.
  if (isDir) return SKIP_DIRS.has(name) || rel === "backend/open_webui/models";
  return SKIP_FILE.test(rel);
};

const ROUTE = /^[ \t]*@(?:router|app|sio|sub_app|webui_app)\.(?:get|post|put|patch|delete|head|options|websocket|api_route|on|event|middleware)\b|^[ \t]*(?:app|router)\.(?:add_api_route|add_websocket_route|mount|include_router|add_middleware)\(|\bsio\.on\(/gm;
const BACKEND_SINK = new RegExp([
  "get_verified_user|get_admin_user|get_current_user|has_permission|has_access|check_access|access_control|Depends\\(",
  "UploadFile|FileResponse|StreamingResponse|\\bopen\\(|shutil\\.|os\\.path|pathlib|Path\\(|tempfile|zipfile|tarfile",
  "\\brequests\\.|aiohttp|httpx|urlopen|urlparse|validate_url|\\bssrf\\b|allow_redirects",
  "\\bre\\.(?:compile|search|match|findall|finditer|sub|fullmatch|split)\\(|fnmatch|\\bregex\\b",
  "\\bexec\\(|\\beval\\(|subprocess|os\\.system|create_subprocess|importlib|\\bcompile\\(|__import__|plugin|\\bPIL\\b|Image\\.open|pickle|yaml\\.(?:load|unsafe)",
  "rrule|recurrence|croniter|\\bjwt\\b|decode_token|create_token|verify_password|oauth|session|cookie|\\btoken\\b",
  "allow_origins|CORSMiddleware|cors_allowed_origins|\\borigin\\b|websocket|sio\\.emit",
].join("|"), "g");

const FRONT_EXT = /\.(svelte|ts|js)$/;
const FRONT_ROOTS = ["src/lib", "src/routes"];
const FRONT_SINK = /\{@html\b|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\(|DOMPurify|\bmarked\b|renderAsync|docx-preview|window\.open\(|postMessage\(|\bhref=\{|iframe|srcdoc/g;
// A frontend file is a candidate only when it holds one of the markers that put untrusted data into the DOM or navigate to it.
const FRONT_GATE = /\{@html\b|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\(|renderAsync|DOMPurify|\bmarked\b|window\.open\(|srcdoc|\bhref=\{/;

const BACKEND_ROOT = "backend/open_webui";

/** Module path of a Python file, as written in `from open_webui.x.y import z`. */
const moduleOf = (rel) => rel.slice("backend/".length).replace(/\.py$/, "").replace(/\/__init__$/, "").replaceAll("/", ".");

export function select(dir) {
  const files = walk(dir, skip);
  const backend = files.filter((f) => f.startsWith(`${BACKEND_ROOT}/`) && f.endsWith(".py"));
  const text = new Map(backend.map((f) => [f, read(dir, f)]));
  const routes = new Map(backend.map((f) => [f, count(text.get(f), ROUTE)]));
  const sinks = new Map(backend.map((f) => [f, count(text.get(f), BACKEND_SINK)]));
  // Modules imported by a file that registers routes (one hop, `from open_webui.a.b import c` or `import open_webui.a.b`).
  const known = new Map(backend.map((f) => [moduleOf(f), f]));
  const imported = new Set();
  for (const f of backend.filter((x) => routes.get(x) > 0)) {
    for (const m of text.get(f).matchAll(/^[ \t]*(?:from|import)\s+(open_webui(?:\.[A-Za-z_][\w]*)*)(?:\s+import\s+([^\n(]+|\([^)]*\)))?/gm)) {
      const base = m[1];
      if (known.has(base)) imported.add(known.get(base));
      for (const name of (m[2] ?? "").replace(/[()\n]/g, " ").split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean)) if (known.has(`${base}.${name}`)) imported.add(known.get(`${base}.${name}`));
    }
  }
  const backendRows = backend
    .filter((f) => routes.get(f) > 0 || (imported.has(f) && sinks.get(f) >= SINK_MIN))
    .map((f) => ({ path: f, score: routes.get(f) + sinks.get(f) }));

  const front = files.filter((f) => FRONT_ROOTS.some((r) => f.startsWith(`${r}/`)) && FRONT_EXT.test(f));
  const frontRows = [];
  for (const f of front) {
    const t = read(dir, f);
    if (FRONT_GATE.test(t)) frontRows.push({ path: f, score: count(t, FRONT_SINK) });
  }
  return {
    considered: files.length,
    groups: [
      { label: "backend", cap: BACKEND_CAP, eligible: backendRows.length, rows: topN(backendRows, BACKEND_CAP) },
      { label: "frontend", cap: FRONTEND_CAP, eligible: frontRows.length, rows: topN(frontRows, FRONTEND_CAP) },
    ],
  };
}

if (isMain(import.meta.url)) {
  const usage = `usage: node ${fileURLToPath(import.meta.url)} <clone-dir> [--out file]`;
  try {
    const o = parseSelectArgs(process.argv.slice(2), usage);
    emit({ name: "open-webui", rule: RULE, outFile: o.out, ...select(o.dir) });
  } catch (e) { console.error(e.message); process.exit(2); }
}
