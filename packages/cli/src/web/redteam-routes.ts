/**
 * Red team routes of the web console (/api/redteam/...): the saved-run browser and the setup form that writes redteam.yaml.
 * They sit behind the console's own guards (bound Host, same Origin, the per-session control token, team roles and the route
 * permission table in enterprise/src/rbac/routes.ts); nothing here relaxes them.
 *
 * Files are only touched inside the console's project folder. A `config` or `output` path is resolved against that folder and
 * refused when it, or the real path of its nearest existing parent, leaves it. A run is read only by an id that matches the
 * run-id pattern, from `.redteam/runs` next to the config, and nothing is ever served by path. Run content is untrusted: the
 * store clips it, removes control characters and masks credentials, and every answer is JSON or a download.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { burpPayloads, ConfigError, dpoRowsFromEval, evalResultsToSuites, parseConfigText, renderDpo, renderEvalOtlp, parseResults, planTests, renderTabular, type EvalResults, type RedteamConfig, type RedteamResults } from "@0/engine";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { compareRuns, listRuns, loadRun, rawResults, RUN_ID, type RunView } from "./redteam-store.js";
import { configFromForm, discoverSetupTarget, formFromConfig, setupOptions, testTarget, toYaml, type SetupDiscoverDeps, type TestTargetDeps } from "./redteam-setup-form.js";

export const EXPORT_FORMATS = ["json", "md", "sarif", "html", "junit", "csv", "burp", "failed", "dpo", "otlp"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const EXPORT_TYPES: Record<ExportFormat, string> = { json: "application/json", md: "text/markdown", sarif: "application/sarif+json", html: "text/html", junit: "application/xml", csv: "text/csv", burp: "text/plain", failed: "application/json", dpo: "application/x-ndjson", otlp: "application/json" };
const EXPORT_EXTENSIONS: Partial<Record<ExportFormat, string>> = { junit: "xml", burp: "txt", failed: "failed.json", dpo: "jsonl", otlp: "otlp.json" };
const DEFAULT_CONFIG = "redteam.yaml";
const MAX_PATH = 1024;
const MAX_FORM_BYTES = 64 * 1024;
const MAX_LOAD_BYTES = 512 * 1024;

export interface RedteamRouteContext {
  /** The console's project folder. Every file read or written by these routes is inside it. */
  root: string;
  /** Test seam for the setup write. */
  write?: (path: string, text: string, exclusive: boolean) => void;
  /** Test seam for the setup target test (environment and fetch). */
  testTarget?: TestTargetDeps;
  /** Test seam for setup discover (environment, fetch, a fake discoverTarget). */
  discover?: SetupDiscoverDeps;
  /** The console's findings database; results sent from a review are imported into it. */
  dbPath?: string;
  /** The signed-in team member's display name, for review comments; undefined without team mode. */
  actor?: (req: IncomingMessage) => string | undefined;
}

const isInside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * A path given by the browser, resolved against the project folder. Refused when it leaves the folder, also through a symbolic
 * link on the way: the nearest folder of the path that exists is resolved to its real path and checked again.
 */
export function resolveInProject(root: string, given: string, label: string, options: { followLeaf?: boolean } = {}): string {
  if (given.length === 0 || given.length > MAX_PATH || given.includes("\0")) throw new WebRequestError(`${label} must be a file path of at most ${MAX_PATH} characters.`, 400);
  const realRoot = realpathSync(root);
  const target = resolve(realRoot, given);
  if (!isInside(realRoot, target) && !isInside(resolve(root), target)) throw new WebRequestError(`${label} must be inside the project folder.`, 400);
  // The file itself is kept as named (a symbolic link there is the caller's to refuse); its folders are resolved.
  let existing = dirname(target); const rest = [basename(target)];
  while (!existsSync(existing)) { const parent = dirname(existing); if (parent === existing) break; rest.unshift(basename(existing)); existing = parent; }
  let real = join(realpathSync(existing), ...rest);
  if (options.followLeaf && existsSync(real)) real = realpathSync(real);
  if (!isInside(realRoot, real)) throw new WebRequestError(`${label} must be inside the project folder.`, 400);
  return real;
}

/** The config file and the runs directory next to it (`.redteam/runs`), both inside the project folder. */
export function runsLocation(root: string, config: string | null): { configPath: string; dir: string } {
  const configPath = resolveInProject(root, config || DEFAULT_CONFIG, "config");
  return { configPath, dir: resolveInProject(root, join(dirname(configPath), ".redteam", "runs"), "runs directory", { followLeaf: true }) };
}

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");
/** Markdown for an eval run: a table of every cell. The attack renderer in the CLI handles attack runs. */
export function evalMarkdown(run: RunView): string {
  const lines = [`# Red-team eval ${run.id}`, "", `Created ${run.createdAt}. Targets: ${run.targets.join(", ") || "none"}. ${run.pass} passed, ${run.fail} failed, ${run.inconclusive} inconclusive.`, "", "| Prompt | Case | Target | Status | Reason |", "| --- | --- | --- | --- | --- |"];
  for (const row of run.rows) lines.push(`| ${cell(row.strategy)} | ${cell(row.test)} | ${cell(row.target)} | ${row.verdict} | ${cell(row.reason)} |`);
  return `${lines.join("\n")}\n`;
}

/**
 * One run in a report format, or undefined when the format does not apply to the run. Reuses the `redteam report` renderers.
 * `burp` lists the failing inputs (Burp Intruder payloads), `failed` is the JSON cut to failing results, `dpo` pairs a passing and a
 * failing reply of the same eval input as JSONL (eval runs only).
 */
export async function exportRun(dir: string, run: RunView, format: ExportFormat, options: { jsonEscape?: boolean } = {}): Promise<string | undefined> {
  if (run.kind === "eval") {
    if (format === "json") return `${JSON.stringify(rawResults(dir, run.id), null, 2)}\n`;
    if (format === "burp" || format === "failed" || format === "dpo") {
      const raw = rawResults(dir, run.id) as Partial<EvalResults> | undefined;
      if (!raw || !Array.isArray(raw.cells)) return undefined;
      const failing = raw.cells.filter(cell => cell.status === "fail");
      if (format === "burp") return burpPayloads(failing.map(cell => cell.input), options);
      if (format === "failed") return `${JSON.stringify({ ...raw, cells: failing }, null, 2)}\n`;
      return renderDpo(dpoRowsFromEval(raw.cells));
    }
    if (format === "md") return evalMarkdown(run);
    if (format === "otlp") {
      const raw = rawResults(dir, run.id) as Partial<EvalResults> | undefined;
      if (!raw || !Array.isArray(raw.cells)) return undefined;
      return renderEvalOtlp(raw as EvalResults);
    }
    if (format === "junit" || format === "csv") {
      const raw = rawResults(dir, run.id) as Partial<EvalResults> | undefined;
      // Older saved runs may lack the cells list; those cannot be exported as test cases.
      if (!raw || !Array.isArray(raw.cells) || !Array.isArray(raw.targets)) return undefined;
      return renderTabular(evalResultsToSuites(raw as EvalResults), format);
    }
    return undefined;
  }
  if (format === "dpo") return undefined;
  let results: RedteamResults;
  try { results = parseResults(JSON.stringify(rawResults(dir, run.id))); } catch { return undefined; }
  const { renderFormat } = await import("../commands/redteam-report.js");
  return renderFormat(results, format, options);
}

function download(res: ServerResponse, body: string, format: ExportFormat, id: string): void {
  const data = Buffer.from(body, "utf8");
  res.writeHead(200, {
    "Content-Type": `${EXPORT_TYPES[format]}; charset=utf-8`, "Content-Disposition": `attachment; filename="redteam-${id}.${EXPORT_EXTENSIONS[format] ?? format}"`,
    "Content-Length": data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  res.end((res.req as IncomingMessage | undefined)?.method === "HEAD" ? undefined : data);
}

const problem = (error: unknown): string => (error instanceof ConfigError ? error.problems.join("\n") : error instanceof Error ? error.message : "bad request");

/** The setup target: a .yaml or .yml file inside the project folder, outside .git, and not a symbolic link. */
function setupTarget(root: string, output: unknown): string {
  if (output !== undefined && typeof output !== "string") throw new WebRequestError("output must be a file path.", 400);
  const file = resolveInProject(root, output || DEFAULT_CONFIG, "output");
  if (![".yaml", ".yml"].includes(extname(file).toLowerCase())) throw new WebRequestError("output must end in .yaml or .yml.", 400);
  if (relative(realpathSync(root), file).split(/[\\/]/).includes(".git")) throw new WebRequestError("output must not be inside .git.", 400);
  if (!existsSync(dirname(file))) throw new WebRequestError("The folder for output does not exist.", 400);
  return file;
}

const defaultWrite = (path: string, text: string, exclusive: boolean): void => writeFileSync(path, text, { mode: 0o644, flag: exclusive ? "wx" : "w" });

/** Answers /api/redteam/... and returns true, or returns false for any other path. */
export async function handleRedteamRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  if (!url.pathname.startsWith("/api/redteam/")) return false;
  const route = url.pathname.slice("/api/redteam/".length);
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";

  // Runs started from the console, and the triage of results, each live in their own module.
  if (route === "jobs" || route.startsWith("jobs/")) {
    const { handleRedteamJobsRequest } = await import("./redteam-jobs-routes.js");
    if (await handleRedteamJobsRequest(req, res, url, context)) return true;
  }
  if (route === "reviews" || route.startsWith("reviews/")) {
    const { handleRedteamReviewRequest } = await import("./redteam-review-routes.js");
    if (await handleRedteamReviewRequest(req, res, url, context)) return true;
  }

  if (route === "setup/options") {
    if (!reading) throw new WebRequestError("Use GET to read the setup options.", 405);
    json(res, 200, setupOptions(), { conditional: true });
    return true;
  }
  if (route === "setup/load") {
    if (!reading) throw new WebRequestError("Use GET to load a config.", 405);
    const file = resolveInProject(context.root, url.searchParams.get("config") || DEFAULT_CONFIG, "config", { followLeaf: true });
    if (![".yaml", ".yml", ".json"].includes(extname(file).toLowerCase())) throw new WebRequestError("config must end in .yaml, .yml or .json.", 400);
    let stat: ReturnType<typeof lstatSync> | undefined;
    try { stat = lstatSync(file); } catch { stat = undefined; }
    if (!stat) { json(res, 404, { error: "config does not exist." }); return true; }
    if (!stat.isFile()) throw new WebRequestError("config is not a regular file.", 400);
    if (stat.size > MAX_LOAD_BYTES) throw new WebRequestError(`config is larger than ${MAX_LOAD_BYTES / 1024} KiB.`, 400);
    let config: RedteamConfig;
    try { config = parseConfigText(readFileSync(file, "utf8")); } catch (error) { json(res, 422, { error: problem(error) }); return true; }
    json(res, 200, { path: file, output: relative(realpathSync(context.root), file), form: formFromConfig(config) });
    return true;
  }
  if (route === "setup/test-target") {
    if (method !== "POST") throw new WebRequestError("Use POST with one target.", 405);
    const body = await readJsonObject<Record<string, unknown>>(req, MAX_FORM_BYTES);
    try { json(res, 200, await testTarget(body["target"], context.testTarget)); } catch (error) { json(res, 400, { error: problem(error) }); }
    return true;
  }
  if (route === "setup/discover") {
    if (method !== "POST") throw new WebRequestError("Use POST with one target.", 405);
    const body = await readJsonObject<Record<string, unknown>>(req, MAX_FORM_BYTES);
    try { json(res, 200, await discoverSetupTarget(body["target"], context.discover)); } catch (error) { json(res, 400, { error: problem(error) }); }
    return true;
  }
  if (route === "setup" || route === "setup/preview") {
    if (method !== "POST") throw new WebRequestError("Use POST with the setup form.", 405);
    const form = await readJsonObject<Record<string, unknown>>(req, MAX_FORM_BYTES);
    let config: RedteamConfig;
    try { config = configFromForm(form); } catch (error) { json(res, 400, { error: problem(error) }); return true; }
    if (route === "setup/preview") {
      const plan = planTests(config);
      const line = (test: (typeof plan.tests)[number]) => `${test.kind === "generator" ? test.generatorId ?? test.id : test.id}  (${test.area})`;
      const agents = config.targets.filter(target => target.kind === "agent").length, replies = config.targets.length - agents;
      const total = (plan.tests.length * agents + plan.chatTests.length * replies) * plan.strategies.length * config.runsPerTest;
      json(res, 200, { tests: plan.tests.map(line), chatTests: plan.chatTests.map(line), strategies: plan.strategies, targets: config.targets.length, total, warnings: plan.warnings, yaml: toYaml(config) });
      return true;
    }
    if (form["overwrite"] !== undefined && typeof form["overwrite"] !== "boolean") throw new WebRequestError("overwrite must be true or false.", 400);
    const file = setupTarget(context.root, form["output"]);
    const overwrite = form["overwrite"] === true;
    let stat: ReturnType<typeof lstatSync> | undefined;
    try { stat = lstatSync(file); } catch { stat = undefined; }
    if (stat?.isSymbolicLink() || (stat && !stat.isFile())) throw new WebRequestError("output exists and is not a regular file.", 400);
    if (stat && !overwrite) { json(res, 409, { error: `${file} already exists. Send overwrite: true to replace it.` }); return true; }
    const yaml = toYaml(config);
    try { (context.write ?? defaultWrite)(file, yaml, !overwrite); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") { json(res, 409, { error: `${file} already exists. Send overwrite: true to replace it.` }); return true; }
      throw error;
    }
    json(res, 200, { path: file, yaml });
    return true;
  }

  if (!reading) throw new WebRequestError("The red-team run views are read-only.", 405);
  const { configPath, dir } = runsLocation(context.root, url.searchParams.get("config"));
  if (route === "runs") {
    json(res, 200, { dir, configPath, configExists: existsSync(configPath), ...listRuns(dir) });
    return true;
  }
  const one = /^runs\/([^/]+)(\/export)?$/.exec(route);
  if (one) {
    const loaded = loadRun(dir, one[1]!);
    if (!("run" in loaded)) { json(res, loaded.status, { error: loaded.error }); return true; }
    if (!one[2]) { json(res, 200, loaded.run); return true; }
    const format = url.searchParams.get("format") ?? "json";
    if (!(EXPORT_FORMATS as readonly string[]).includes(format)) { json(res, 400, { error: `format must be one of: ${EXPORT_FORMATS.join(", ")}` }); return true; }
    const body = await exportRun(dir, loaded.run, format as ExportFormat, url.searchParams.get("escape") === "json" ? { jsonEscape: true } : {});
    if (body === undefined) { json(res, 400, { error: `${format} export is not available for ${loaded.run.kind} runs` }); return true; }
    download(res, body, format as ExportFormat, loaded.run.id);
    return true;
  }
  if (route === "compare") {
    const a = url.searchParams.get("a") ?? ""; const b = url.searchParams.get("b") ?? "";
    if (!RUN_ID.test(a) || !RUN_ID.test(b)) { json(res, 400, { error: "a and b must be run ids" }); return true; }
    const left = loadRun(dir, a); const right = loadRun(dir, b);
    if (!("run" in left)) { json(res, left.status, { error: `a: ${left.error}` }); return true; }
    if (!("run" in right)) { json(res, right.status, { error: `b: ${right.error}` }); return true; }
    if (left.run.kind !== right.run.kind) { json(res, 400, { error: "only runs of the same kind can be compared" }); return true; }
    json(res, 200, compareRuns(left.run, right.run));
    return true;
  }
  json(res, 404, { error: "Not found" });
  return true;
}
