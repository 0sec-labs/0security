#!/usr/bin/env node
// Deterministic file selection for the Flowise flowise-ui@3.1.2 fixture (docs/design/benchmark-pre-fix-commits.md, section 4).
//
//   node scripts/bench/real-apps/select-flowise.mjs <clone-dir> [--out scripts/bench/real-apps/flowise.scope.txt]
//
// Reads the pre-fix tree as text and never sees a fix diff. A file is in scope when it is an entry point:
//   (a) in packages/server/src it registers an HTTP route, middleware, WebSocket or webhook handler, or
//   (b) it is reached from such a file through at most two local imports (route -> controller -> service) and it handles
//       request data: auth, credentials, files, URLs, workspaces, queries (at least SINK_MIN sink keywords), or
//   (c) in packages/components it runs code or reaches the network or the file system on behalf of a flow
//       (NodeVM, vm2, Pyodide, eval, child_process, file writes, fetches of a variable URL).
// Candidates are ranked by (route count + sink keyword count), ties by path, and cut at one fixed cap per group (GROUP_CAP, scope rule v2). No hand picks.
import { dirname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../lib.mjs";
import { GROUP_CAP, count, emit, parseSelectArgs, read, topN, walk } from "./select-lib.mjs";

export const RULE = "flowise-v2 (routes + two-hop request handlers + code-running component files; cap 75 per group, 2 groups, at most 150 files)";
export const SERVER_CAP = GROUP_CAP;
export const COMPONENTS_CAP = GROUP_CAP;
export const SINK_MIN = 3;
// A line that runs code counts this many times a line that only reaches the network, the disk or a database.
export const CODE_WEIGHT = 5;
const HOPS = 2;

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "test", "tests", "__tests__", "__mocks__", "docs", "i18n", "assets", "images", "static", "migrations", "credentials", ".github", "docker", "ui", "agentflow", "api-documentation"]);
const SKIP_FILE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|CHANGELOG\.md)$|\.(test|spec)\.|\.d\.ts$|\.min\.|\.(png|jpe?g|gif|svg|ico|woff2?|ttf|pdf|zip|lock|map|json|md)$/i;
const skip = (rel, isDir) => (isDir ? SKIP_DIRS.has(rel.split("/").pop()) : SKIP_FILE.test(rel));

const SERVER_ROOT = "packages/server/src";
const COMPONENT_ROOTS = ["packages/components/nodes", "packages/components/src"];
const TS = /\.(ts|js)$/;

const ROUTE = /\b(?:router|app|apiRouter|publicRouter)\.(?:get|post|put|patch|delete|all|use|route)\(|\bio\.on\(|\bsocket\.on\(|\bwebhook\b|\bupgrade\b/g;
const SERVER_SINK = new RegExp([
  "req\\.(?:body|params|query|headers|files?)\\b|res\\.(?:send|json|redirect|download|sendFile)\\(",
  "checkPermission|hasPermission|verifyToken|authenticate|authorize|workspaceId|organizationId|\\bapiKey\\b|\\bjwt\\b|\\boauth2?\\b|passport|session|cookie|\\bcors\\b|\\borigin\\b",
  "credential|encryptCredentialData|decryptCredentialData|getEncryptionKey",
  "\\bfs\\.|\\bpath\\.(?:join|resolve)|multer|upload|createWriteStream|createReadStream|readFileSync|writeFileSync|getStoragePath|\\bs3\\b|S3Client",
  "\\baxios\\b|\\bfetch\\(|\\bhttp\\.request|isValidUrl|isSSRF|httpSecurity|checkDenyList|\\bdns\\b|\\bnew URL\\(",
  "createQueryBuilder|\\.query\\(|\\bQueryRunner\\b|\\bDataSource\\b|\\bfindOneBy\\b|\\bwhere\\(",
  "\\beval\\(|new Function\\(|\\bvm2?\\b|NodeVM|child_process|\\bspawn\\(|\\bexec(?:Sync)?\\(|execFile|Pyodide|\\bpython\\b",
  "executeJavaScriptCode|customFunction|overrideConfig|\\bmcp\\b|stripe",
].join("|"), "g");
const CODE_SINK = /NodeVM|\bvm2\b|\bnew Function\(|\beval\(|child_process|\bspawn\(|\bexec(?:Sync)?\(|execFile|pyodide|\bPython\b|executeJavaScriptCode|\.runPython|\bimport\s*\(\s*[^'"`)]/g;
const COMPONENT_SINK = /NodeVM|\bvm2\b|\bnew Function\(|\beval\(|child_process|\bspawn\(|\bexec(?:Sync)?\(|execFile|pyodide|runPython|executeJavaScriptCode|writeFileSync|createWriteStream|\bfs\.(?:write|append|unlink|rm)|\baxios\b|\bfetch\(|\bnew URL\(|isSSRF|httpSecurity|checkDenyList|path\.join|path\.resolve|\bs3\b|PutObjectCommand|GetObjectCommand|\bmcp\b|StdioClientTransport|customMCP|DataSource|createQueryBuilder|\.query\(|\bsql\b|sqlite/gi;

const RELATIVE_IMPORT = /(?:from|import|require\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;

/** The local file a relative import points at, among the known files; undefined when it is not one of them. */
function resolveImport(from, spec, known) {
  const base = posix.normalize(posix.join(dirname(from), spec)).replace(/\.(m?js|ts)$/, "");
  return [`${base}.ts`, `${base}.js`, `${base}/index.ts`, `${base}/index.js`].find((p) => known.has(p));
}

export function select(dir) {
  const files = walk(dir, skip);
  const server = files.filter((f) => f.startsWith(`${SERVER_ROOT}/`) && TS.test(f));
  const text = new Map(server.map((f) => [f, read(dir, f)]));
  const known = new Set(server);
  const routes = new Map(server.map((f) => [f, count(text.get(f), ROUTE)]));
  const sinks = new Map(server.map((f) => [f, count(text.get(f), SERVER_SINK)]));
  // Files reached from a route file within HOPS local imports.
  const reached = new Set();
  let frontier = server.filter((f) => routes.get(f) > 0);
  for (let hop = 0; hop < HOPS; hop++) {
    const next = [];
    for (const f of frontier) {
      for (const m of text.get(f).matchAll(RELATIVE_IMPORT)) {
        const target = resolveImport(f, m[1], known);
        if (target && !reached.has(target)) { reached.add(target); next.push(target); }
      }
    }
    frontier = next;
  }
  const serverRows = server
    .filter((f) => routes.get(f) > 0 || (reached.has(f) && sinks.get(f) >= SINK_MIN))
    .map((f) => ({ path: f, score: routes.get(f) + sinks.get(f) }));

  const components = files.filter((f) => COMPONENT_ROOTS.some((r) => f.startsWith(`${r}/`)) && TS.test(f));
  const componentRows = [];
  for (const f of components) {
    const t = read(dir, f);
    if (count(t, CODE_SINK) >= 1 || count(t, COMPONENT_SINK) >= SINK_MIN) componentRows.push({ path: f, score: CODE_WEIGHT * count(t, CODE_SINK) + count(t, COMPONENT_SINK) });
  }
  return {
    considered: files.length,
    groups: [
      { label: "server", cap: SERVER_CAP, eligible: serverRows.length, rows: topN(serverRows, SERVER_CAP) },
      { label: "components", cap: COMPONENTS_CAP, eligible: componentRows.length, rows: topN(componentRows, COMPONENTS_CAP) },
    ],
  };
}

if (isMain(import.meta.url)) {
  const usage = `usage: node ${fileURLToPath(import.meta.url)} <clone-dir> [--out file]`;
  try {
    const o = parseSelectArgs(process.argv.slice(2), usage);
    emit({ name: "flowise", rule: RULE, outFile: o.out, ...select(o.dir) });
  } catch (e) { console.error(e.message); process.exit(2); }
}
