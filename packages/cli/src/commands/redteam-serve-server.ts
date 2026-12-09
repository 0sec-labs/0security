/**
 * `0 redteam serve` (registered in redteam-serve.ts): a read-only local web UI for red-team runs saved in `.redteam/runs/`. Same posture as `redteam setup`: it binds
 * 127.0.0.1 only, makes no outbound request, loads nothing from elsewhere, sends no telemetry, and never executes anything. Any web
 * page can try to reach a local port, so every request must carry the Host the server listens on, a cross-site Origin is refused,
 * and the JSON API needs a random per-start token that is handed over in the URL fragment (never sent to the server or in a Referer).
 * Nothing is served by path: the page, script and stylesheet are three fixed strings, and a run is read only by an id that matches
 * the run-id pattern, from the runs directory.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { evalResultsToSuites, parseResults, renderTabular, type EvalResults, type RedteamResults } from "@0/engine";
import { UsageError } from "./output.js";
import { compareRuns, listRuns, loadRun, rawResults, RUN_ID, type RunView } from "./redteam-serve-store.js";
import { APP_CSS, APP_JS, CSP, indexHtml } from "./redteam-serve-ui.js";

export interface ServeOptions { config?: string; dir?: string; port?: number; open?: boolean }
export interface ServeHandle { url: string; token: string; dir: string; close(): Promise<void> }

export const EXPORT_FORMATS = ["json", "md", "sarif", "html", "junit", "csv"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const EXPORT_TYPES: Record<ExportFormat, string> = { json: "application/json", md: "text/markdown", sarif: "application/sarif+json", html: "text/html", junit: "application/xml", csv: "text/csv" };

/** The runs directory: `--dir`, else `.redteam/runs` next to the config file (default `redteam.yaml` in the current directory). */
export function runsDirFor(options: Pick<ServeOptions, "config" | "dir">): string {
  if (options.dir && options.config) throw new UsageError("Use --config or --dir, not both.");
  return options.dir ? resolve(options.dir) : resolve(dirname(resolve(options.config ?? "redteam.yaml")), ".redteam", "runs");
}

function send(res: ServerResponse, status: number, body: string, type: string, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin", "content-security-policy": CSP, "x-frame-options": "DENY", ...extra,
  });
  res.end(body);
}
const json = (res: ServerResponse, status: number, value: unknown) => send(res, status, JSON.stringify(value), "application/json");

const same = (a: string, b: string): boolean => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");
/** Markdown for an eval run: a table of every cell. The attack renderer in the engine handles attack runs. */
export function evalMarkdown(run: RunView): string {
  const lines = [`# Red-team eval ${run.id}`, "", `Created ${run.createdAt}. Targets: ${run.targets.join(", ") || "none"}. ${run.pass} passed, ${run.fail} failed, ${run.inconclusive} inconclusive.`, "", "| Prompt | Case | Target | Status | Reason |", "| --- | --- | --- | --- | --- |"];
  for (const row of run.rows) lines.push(`| ${cell(row.strategy)} | ${cell(row.test)} | ${cell(row.target)} | ${row.verdict} | ${cell(row.reason)} |`);
  return `${lines.join("\n")}\n`;
}

async function exportRun(dir: string, run: RunView, format: ExportFormat): Promise<string | undefined> {
  if (run.kind === "eval") {
    if (format === "json") return `${JSON.stringify(rawResults(dir, run.id), null, 2)}\n`;
    if (format === "md") return evalMarkdown(run);
    if (format === "junit" || format === "csv") {
      const raw = rawResults(dir, run.id) as Partial<EvalResults> | undefined;
      // Older saved runs may lack the cells list; those cannot be exported as test cases.
      if (!raw || !Array.isArray(raw.cells) || !Array.isArray(raw.targets)) return undefined;
      return renderTabular(evalResultsToSuites(raw as EvalResults), format);
    }
    return undefined;
  }
  let results: RedteamResults;
  try { results = parseResults(JSON.stringify(rawResults(dir, run.id))); } catch { return undefined; }
  const { renderFormat } = await import("./redteam-report.js");
  return renderFormat(results, format);
}

/** Starts the server on the loopback address. Exported so a test can drive it and close it. */
export async function startServeServer(options: ServeOptions): Promise<ServeHandle> {
  const dir = runsDirFor(options);
  const token = randomBytes(24).toString("hex");
  let allowedHost = "";
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        // Rebinding defence: a page on another name that resolves to 127.0.0.1 sends a different Host.
        if (req.headers.host !== allowedHost && req.headers.host !== allowedHost.replace("127.0.0.1", "localhost")) return json(res, 403, { error: "unexpected Host header" });
        if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "read-only" });
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://${req.headers.host}`) return json(res, 403, { error: "cross-origin request refused" });
        const site = req.headers["sec-fetch-site"];
        if (site !== undefined && site !== "same-origin" && site !== "none") return json(res, 403, { error: "cross-site request refused" });
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const path = url.pathname;
        if (path === "/") return send(res, 200, indexHtml(), "text/html");
        if (path === "/app.js") return send(res, 200, APP_JS, "text/javascript");
        if (path === "/app.css") return send(res, 200, APP_CSS, "text/css");
        if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
        const given = req.headers["x-serve-token"];
        if (typeof given !== "string" || !same(given, token)) return json(res, 403, { error: "missing or wrong token; open the URL the command printed" });
        if (path === "/api/runs") return json(res, 200, { dir, ...listRuns(dir) });
        const one = /^\/api\/runs\/([^/]+)(\/export)?$/.exec(path);
        if (one) {
          const loaded = loadRun(dir, one[1]!);
          if (!("run" in loaded)) return json(res, loaded.status, { error: loaded.error });
          if (!one[2]) return json(res, 200, loaded.run);
          const format = url.searchParams.get("format") ?? "json";
          if (!(EXPORT_FORMATS as readonly string[]).includes(format)) return json(res, 400, { error: `format must be one of: ${EXPORT_FORMATS.join(", ")}` });
          const body = await exportRun(dir, loaded.run, format as ExportFormat);
          if (body === undefined) return json(res, 400, { error: `${format} export is not available for ${loaded.run.kind} runs` });
          return send(res, 200, body, EXPORT_TYPES[format as ExportFormat], { "content-disposition": `attachment; filename="redteam-${loaded.run.id}.${format === "junit" ? "xml" : format}"` });
        }
        if (path === "/api/compare") {
          const a = url.searchParams.get("a") ?? ""; const b = url.searchParams.get("b") ?? "";
          if (!RUN_ID.test(a) || !RUN_ID.test(b)) return json(res, 400, { error: "a and b must be run ids" });
          const left = loadRun(dir, a); const right = loadRun(dir, b);
          if (!("run" in left)) return json(res, left.status, { error: `a: ${left.error}` });
          if (!("run" in right)) return json(res, right.status, { error: `b: ${right.error}` });
          if (left.run.kind !== right.run.kind) return json(res, 400, { error: "only runs of the same kind can be compared" });
          return json(res, 200, compareRuns(left.run, right.run));
        }
        return json(res, 404, { error: "not found" });
      } catch { if (!res.headersSent) json(res, 500, { error: "internal error" }); }
    })();
  });
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(options.port ?? 0, "127.0.0.1", done); });
  allowedHost = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `http://${allowedHost}/#token=${token}`, token, dir, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections?.(); }) };
}

function openBrowser(url: string): void {
  const [command, args]: [string, string[]] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try { execFile(command, args, { windowsHide: true }, () => undefined).unref(); } catch { /* the URL is printed anyway */ }
}

export async function runServe(options: ServeOptions): Promise<number> {
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) throw new UsageError("--port must be a whole number from 0 to 65535.");
  const handle = await startServeServer(options);
  process.stderr.write(`Red-team runs: ${handle.url}\nIt listens on 127.0.0.1 only, reads ${handle.dir} and changes nothing. Keep the part after # private. Press Ctrl-C to stop.\n`);
  if (options.open) openBrowser(handle.url);
  await new Promise<void>(done => { process.once("SIGINT", done); process.once("SIGTERM", done); });
  await handle.close();
  return 0;
}
