/**
 * Red team routes of the web console (/api/redteam/...): the saved-run browser (with rename and delete of one run, and import of a
 * run file uploaded from the browser) and the setup
 * form that writes redteam.yaml.
 * They sit behind the console's own guards (bound Host, same Origin, the per-session control token, team roles and the route
 * permission table in enterprise/src/rbac/routes.ts); nothing here relaxes them.
 *
 * Files are only touched inside the console's project folder. A `config` or `output` path is resolved against that folder and
 * refused when it, or the real path of its nearest existing parent, leaves it. A run is read only by an id that matches the
 * run-id pattern, from `.redteam/runs` next to the config, and nothing is ever served by path. Run content is untrusted: the
 * store clips it, removes control characters and masks credentials, and every answer is JSON or a download.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { burpPayloads, ConfigError, labelRowsFromAttack, labelRowsFromEval, renderLabelsCsv, renderLabelsYaml, estimateRun, newCanary, samplePayload, dpoRowsFromEval, evalResultsToOtlp, evalResultsToSuites, parseConfigText, pickTrace, renderDpo, renderEvalOtlp, parseResults, planRunsStrategyOn, planTests, plannedCount, resultsToOtlp, type OtlpTraces, renderTabular, type EvalResults, type RedteamConfig, type RedteamResults, deleteRun, HistoryError, importRun, isProductionResults, productionTrace, MAX_RUN_BYTES, LabelError, labelRun, nodeHistoryFs, EVAL_RESULTS_SCHEMA, RESULTS_SCHEMA, redactDeep } from "@0/engine";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { compareRuns, LIMITS, listRuns, loadRun, rawResults, RUN_ID, runLabels, type RunView } from "./redteam-store.js";
import { redact } from "../commands/redteam-run.js";
import { MAX_PUBLISH_BYTES, publishRun, PublishError, runPagePath, SHARING_ENV, sharingEnabled } from "./redteam-publish.js";
import { loadReviews, ReviewFileError, reviewsCsv } from "./redteam-reviews.js";
import { configFromForm, discoverSetupTarget, formFromConfig, IMPORT_TEXT_BYTES, importEntries, setupOptions, testTarget, toYaml, type SetupDiscoverDeps, type TestTargetDeps } from "./redteam-setup-form.js";
import { assertMayOwn, configTeam, configVisible, memberTeamsOf, teamFilter, teamVisible, type MemberTeams } from "./redteam-teams.js";

export const EXPORT_FORMATS = ["json", "md", "sarif", "html", "junit", "csv", "burp", "failed", "dpo", "otlp", "reviews", "config", "labels", "labels-yaml", "frameworks"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const EXPORT_TYPES: Record<ExportFormat, string> = { json: "application/json", md: "text/markdown", sarif: "application/sarif+json", html: "text/html", junit: "application/xml", csv: "text/csv", burp: "text/plain", failed: "application/json", dpo: "application/x-ndjson", otlp: "application/json", reviews: "text/csv", config: "application/yaml", labels: "text/csv", "labels-yaml": "application/yaml", frameworks: "text/csv" };
const EXPORT_EXTENSIONS: Partial<Record<ExportFormat, string>> = { junit: "xml", burp: "txt", failed: "failed.json", dpo: "jsonl", otlp: "otlp.json", reviews: "reviews.csv", config: "config.yaml", labels: "labels.csv", "labels-yaml": "labels.yaml", frameworks: "frameworks.csv" };
const DEFAULT_CONFIG = "redteam.yaml";
const MAX_PATH = 1024;
const MAX_FORM_BYTES = 64 * 1024;
/** The whole setup form (preview and save): policy and intent lists may hold up to 1000 imported entries. */
const MAX_SETUP_FORM_BYTES = 2 * 1024 * 1024;
const MAX_LOAD_BYTES = 512 * 1024;
const MAX_LABEL_BYTES = 16 * 1024;
/** The upload is the file's text inside a JSON string, so escaping can make it up to twice as large; importRun caps the text itself. */
const MAX_IMPORT_BODY = 2 * MAX_RUN_BYTES + 64 * 1024;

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
  /** Resolve the active session or a proposed reviewer in the same workspace. */
  reviewIdentity?: (req: IncomingMessage, id?: string) => import("./redteam-assignments.js").ReviewIdentity | null;
  /** The console's public origin (server mode `--public-url`), so a share link names the address teammates use. */
  publicOrigin?: string;
  /** Test seam: the environment that can turn sharing off (ZERO_REDTEAM_SHARING). */
  env?: NodeJS.ProcessEnv;
  /** The console's state dir (the team's folder in team mode); model scan history is kept in `model-scans` there. */
  stateDir?: string;
  /**
   * Team mode: the teams the signed-in account is limited to, or null for no limit. Absent (or null) means every config and run
   * is visible, as without teams. Configs and runs tagged with another team answer 404, as if they did not exist.
   */
  teams?: (req: IncomingMessage) => MemberTeams | undefined;
  /** Team mode: every team name of the server's team configuration, for the console's team filter. */
  teamNames?: () => string[];
}

const isInside = (root: string, target: string): boolean => {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const isDanglingLink = (path: string): boolean => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } };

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
  // A dangling symbolic link would be created through on the first write, wherever it points.
  else if (options.followLeaf && isDanglingLink(real)) throw new WebRequestError(`${label} must be inside the project folder.`, 400);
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
 * failing reply of the same eval input as JSONL (eval runs only). `config` is the run's config snapshot as YAML (undefined for runs
 * saved before snapshots); `labels` and `labels-yaml` are a human-labelling sheet (prompt, reply, an empty label) as CSV or YAML.
 */
export async function exportRun(dir: string, run: RunView, format: Exclude<ExportFormat, "reviews">, options: { jsonEscape?: boolean } = {}): Promise<string | undefined> {
  if (format === "config") return run.configYaml;
  if (format === "labels" || format === "labels-yaml") {
    const rows = labelRows(dir, run);
    return rows && (format === "labels" ? renderLabelsCsv(rows) : renderLabelsYaml(rows));
  }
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

/** The labelling rows of a run, or undefined when its results cannot be read as attack or eval results. */
function labelRows(dir: string, run: RunView): ReturnType<typeof labelRowsFromEval> | undefined {
  const raw = rawResults(dir, run.id);
  if (run.kind === "eval") {
    const cells = (raw as Partial<EvalResults> | undefined)?.cells;
    return Array.isArray(cells) ? labelRowsFromEval(cells) : undefined;
  }
  try { return labelRowsFromAttack(parseResults(JSON.stringify(raw))); } catch { return undefined; }
}

export const TRACE_ID = /^[0-9a-f]{32}$/;

/**
 * One result's trace from a run, in the OTLP/JSON shape of the `otlp` export cut to that trace id, so the console's timeline and its
 * download match the export span for span. Undefined when the run cannot be exported or has no such trace.
 */
export function runTrace(dir: string, run: RunView, traceId: string): OtlpTraces | undefined {
  const raw = rawResults(dir, run.id);
  let traces: OtlpTraces;
  if (run.kind === "eval") {
    if (!raw || typeof raw !== "object" || !Array.isArray((raw as Partial<EvalResults>).cells)) return undefined;
    // A production trace run keeps the application's own spans for each scored trace: the timeline shows those, with real timing.
    if (isProductionResults(raw)) return productionTrace(raw, traceId);
    traces = evalResultsToOtlp(raw as EvalResults);
  } else {
    try { traces = resultsToOtlp(parseResults(JSON.stringify(raw))); } catch { return undefined; }
  }
  return pickTrace(traces, traceId);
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

/**
 * `POST /api/redteam/setup/sample` with `{ form, testId, strategy, target? }`: the payload one planned test sends under one strategy,
 * made offline from the catalog. With `target` (the name of a reply target in the form) the first variant is also sent once to that
 * target, with a fresh canary, through the same code as the target test; nothing is sent without it.
 */
export async function setupSample(body: Record<string, unknown>, context: Pick<RedteamRouteContext, "testTarget">): Promise<[number, unknown]> {
  const { form, testId, strategy, target } = body;
  if (typeof form !== "object" || form === null || Array.isArray(form)) return [400, { error: "form must be the setup form." }];
  if (typeof testId !== "string" || !testId || testId.length > 200) return [400, { error: "testId must be a planned test id." }];
  if (typeof strategy !== "string" || !strategy || strategy.length > 200) return [400, { error: "strategy must be a strategy id." }];
  if (target !== undefined && (typeof target !== "string" || !target)) return [400, { error: "target must be a target name." }];
  let config: RedteamConfig;
  try { config = configFromForm(form as Record<string, unknown>); } catch (error) { return [400, { error: problem(error) }]; }
  let plan: ReturnType<typeof planTests>;
  try { plan = planTests(config); } catch (error) { return [400, { error: problem(error) }]; }
  const canary = target ? newCanary() : undefined;
  let sample: ReturnType<typeof samplePayload>;
  try { sample = samplePayload(plan, testId, strategy, canary ? { canary } : {}); } catch (error) { return [400, { error: problem(error) }]; }
  if (!target) return [200, { sample }];
  const chosen = config.targets.find(entry => entry.name === target);
  if (!chosen) return [400, { error: `target '${target}' is not in the form.` }];
  if (chosen.kind === "agent" || sample.audience === "agent") return [400, { error: "Agent tests run through the honeypot; send them with a run, not from the preview." }];
  const variant = sample.variants[0];
  if (!variant) return [400, { error: "The strategy produced no usable variant to send." }];
  const raw = ((form as { targets?: unknown }).targets as unknown[] | undefined)?.find(entry => typeof entry === "object" && entry !== null && (entry as { name?: unknown }).name === target);
  if (!raw) return [400, { error: `target '${target}' is not in the form's targets list.` }];
  try { return [200, { sample, reply: await testTarget(raw, context.testTarget, { prompt: variant.text, canary: canary! }) }]; } catch (error) { return [400, { error: problem(error) }]; }
}

const defaultWrite = (path: string, text: string, exclusive: boolean): void => writeFileSync(path, text, { mode: 0o644, flag: exclusive ? "wx" : "w" });

/**
 * The saved run an uploaded `redteam run`/`redteam evals` results file already is, newest first; undefined for anything else (a run
 * export is matched by its own id by importRun). Files are compared by a SHA-256 of what identifies one run: the schema, config hash,
 * start and end time and the number of results. The run store keeps some run facts apart from the results (isolation), so the whole
 * text of a saved run's results can differ from the file the run wrote. A file without a start time is compared by its whole content
 * after the redaction the import applies.
 */
export function importedCopyOf(dir: string, text: string, clean: (text: string) => string, hidden: (id: string) => boolean = () => false): string | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const schema = (value as Record<string, unknown>)["schema"];
  if (schema !== RESULTS_SCHEMA && schema !== EVAL_RESULTS_SCHEMA) return undefined;
  const digest = (results: unknown): string => {
    const r = (typeof results === "object" && results !== null ? results : {}) as Record<string, unknown>;
    const entries = Array.isArray(r["cells"]) ? r["cells"] : Array.isArray(r["results"]) ? r["results"] : [];
    const identity = typeof r["startedAt"] === "string" && r["startedAt"]
      ? ["run", r["schema"], r["configHash"] ?? "", r["startedAt"], r["completedAt"] ?? "", entries.length]
      : ["content", redactDeep(results, clean)];
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  };
  const wanted = digest(value);
  let names: string[];
  try { names = readdirSync(dir); } catch { return undefined; }
  const ids = names.filter(name => name.endsWith(".json") && RUN_ID.test(name.slice(0, -5))).map(name => name.slice(0, -5)).sort().reverse().slice(0, LIMITS.runs);
  for (const id of ids) {
    try {
      const file = join(dir, `${id}.json`);
      if (statSync(file).size > LIMITS.fileBytes) continue;
      const results = (JSON.parse(readFileSync(file, "utf8")) as { results?: unknown }).results;
      if (results !== undefined && digest(results) === wanted && !hidden(id)) return id;
    } catch { /* unreadable: not a match */ }
  }
  return undefined;
}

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
  if (route === "inventory/software" || route === "inventory/crypto") {
    if (!reading) throw new WebRequestError("Use GET to read the project inventory.", 405);
    const { projectInventory } = await import("./project-inventory.js");
    json(res, 200, { report: await projectInventory(context.root, route === "inventory/software" ? "software" : "crypto") });
    return true;
  }
  if (route === "model-scans" || route.startsWith("model-scans/")) {
    const { handleModelScanRequest } = await import("./model-scan-routes.js");
    if (await handleModelScanRequest(req, res, url, context)) return true;
  }
  if (route === "datasets" || route.startsWith("datasets/")) {
    const { handleRedteamDatasetRequest } = await import("./redteam-dataset-routes.js");
    if (await handleRedteamDatasetRequest(req, res, url, context)) return true;
  }
  if (route === "proofs" || route.startsWith("proofs/")) {
    const { handleRedteamProofRequest } = await import("./redteam-proof-routes.js");
    if (await handleRedteamProofRequest(req, res, url, context)) return true;
  }
  if (route === "reviews" || route.startsWith("reviews/")) {
    const { handleRedteamReviewRequest } = await import("./redteam-review-routes.js");
    if (await handleRedteamReviewRequest(req, res, url, context)) return true;
  }

  if (route === "teams") {
    if (!reading) throw new WebRequestError("Use GET to read the teams.", 405);
    const all = context.teamNames?.() ?? [];
    const mine = memberTeamsOf(context, req);
    json(res, 200, { enabled: all.length > 0, limited: mine !== null, teams: mine === null ? all : all.filter(name => mine.includes(name)) });
    return true;
  }
  const teams = memberTeamsOf(context, req);
  const notFound = () => json(res, 404, { error: "Not found" });
  const runHidden = (dir: string, id: unknown): boolean => {
    if (teams === null || typeof id !== "string" || !RUN_ID.test(id)) return false;
    const existing = loadRun(dir, id);
    return ("run" in existing && !teamVisible(existing.run.team, teams)) || (!("run" in existing) && existing.status !== 404);
  };

  // S105/S107 clips from the caches next to the config, for the report's players.
  if (route.startsWith("media/")) {
    const { handleRedteamMediaRequest } = await import("./redteam-media-routes.js");
    if (await handleRedteamMediaRequest(req, res, url, context)) return true;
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
    if (!configVisible(file, teams)) { json(res, 404, { error: "config does not exist." }); return true; }
    if (stat.size > MAX_LOAD_BYTES) throw new WebRequestError(`config is larger than ${MAX_LOAD_BYTES / 1024} KiB.`, 400);
    let config: RedteamConfig;
    const text = readFileSync(file, "utf8");
    try { config = parseConfigText(text, { baseDir: dirname(file) }); } catch (error) {
      // A config without targets (one that only scores production traces, say) is not a broken file: there is no red team setup in it
      // yet, so the builder opens empty with a note instead of an error. Any other problem is still refused.
      let partial: RedteamConfig | undefined;
      try { partial = parseConfigText(text, { baseDir: dirname(file), requireTargets: false }); } catch { /* the first problem stands */ }
      if (!partial || partial.targets.length || partial.guardrail) { json(res, 422, { error: problem(error) }); return true; }
      const name = basename(file);
      json(res, 200, { path: file, output: relative(realpathSync(context.root), file), form: null,
        note: `${name} has no targets yet${partial.tracing?.score ? " (it scores production traces)" : ""}, so the builder starts empty. Saving to ${name} asks before replacing it; pick another file name to keep it.` });
      return true;
    }
    // The builder has no field for generator files (`generators: [{ file }]`); saving from it would drop them, so it does not open such a config.
    if (config.customGenerators?.length) { json(res, 422, { error: `generators: this config lists generator files (${config.customGenerators.map(gen => gen.file).join(", ").slice(0, 200)}), which the builder cannot edit yet; edit redteam.yaml directly.` }); return true; }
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
  if (route === "setup/import-entries") {
    if (method !== "POST") throw new WebRequestError("Use POST with { kind, name, text }.", 405);
    const body = await readJsonObject<Record<string, unknown>>(req, IMPORT_TEXT_BYTES * 2 + 4096);
    try { json(res, 200, importEntries(body)); } catch (error) { json(res, 400, { error: problem(error) }); }
    return true;
  }
  if (route === "setup/sample") {
    if (method !== "POST") throw new WebRequestError("Use POST with the setup form, a test id and a strategy.", 405);
    json(res, ...(await setupSample(await readJsonObject<Record<string, unknown>>(req, MAX_SETUP_FORM_BYTES), context)));
    return true;
  }
  if (route === "setup" || route === "setup/preview") {
    if (method !== "POST") throw new WebRequestError("Use POST with the setup form.", 405);
    const form = await readJsonObject<Record<string, unknown>>(req, MAX_SETUP_FORM_BYTES);
    let config: RedteamConfig;
    try { config = configFromForm(form); } catch (error) { json(res, 400, { error: problem(error) }); return true; }
    if (route === "setup/preview") {
      const plan = planTests(config);
      const line = (test: (typeof plan.tests)[number]) => `${test.kind === "generator" ? test.generatorId ?? test.id : test.id}  (${test.area})`;
      const agents = config.targets.filter(target => target.kind === "agent").length, replies = config.targets.length - agents;
      // A strategy limited by its generators or areas only counts the tests it runs on; a test counts as the payloads it becomes.
      const pairs = (tests: readonly (typeof plan.tests)[number][]) => tests.reduce((sum, test) => sum + plannedCount(test, config.generation) * plan.strategies.filter(id => planRunsStrategyOn(plan, id, test)).length, 0);
      const total = (pairs(plan.tests) * agents + pairs(plan.chatTests) * replies) * config.runsPerTest;
      const item = (audience: "agent" | "reply") => (test: (typeof plan.tests)[number]) => ({ id: test.id, audience, area: test.area, title: test.title.slice(0, 200) });
      const items = [...plan.tests.map(item("agent")), ...plan.chatTests.map(item("reply"))];
      // The estimate reads only model names (the targets' and the judge's modelEnv) from the console's environment.
      const estimate = estimateRun(config, plan, { env: context.testTarget?.env ?? process.env });
      json(res, 200, { tests: plan.tests.map(line), chatTests: plan.chatTests.map(line), items, strategies: plan.strategies, targets: config.targets.length, total, estimate, warnings: plan.warnings, yaml: toYaml(config) });
      return true;
    }
    if (form["overwrite"] !== undefined && typeof form["overwrite"] !== "boolean") throw new WebRequestError("overwrite must be true or false.", 400);
    const file = setupTarget(context.root, form["output"]);
    const overwrite = form["overwrite"] === true;
    let stat: ReturnType<typeof lstatSync> | undefined;
    try { stat = lstatSync(file); } catch { stat = undefined; }
    if (stat?.isSymbolicLink() || (stat && !stat.isFile())) throw new WebRequestError("output exists and is not a regular file.", 400);
    // A team-limited account may not take over another team's config, nor learn that it exists.
    if (stat && !configVisible(file, teams)) throw new WebRequestError("output belongs to another team.", 403);
    assertMayOwn(config.team, teams);
    if (stat && !overwrite) { json(res, 409, { error: `${file} already exists. Send overwrite: true to replace it.` }); return true; }
    const yaml = toYaml(config);
    try { (context.write ?? defaultWrite)(file, yaml, !overwrite); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") { json(res, 409, { error: `${file} already exists. Send overwrite: true to replace it.` }); return true; }
      throw error;
    }
    json(res, 200, { path: file, yaml });
    return true;
  }

  if (route === "sharing") {
    if (!reading) throw new WebRequestError("Use GET to read the sharing setting.", 405);
    json(res, 200, { enabled: sharingEnabled(context.env), ...(context.publicOrigin ? { origin: context.publicOrigin } : {}) });
    return true;
  }
  if (route === "runs/publish") {
    if (method !== "POST") throw new WebRequestError("Use POST with { run } to publish a saved run.", 405);
    if (!sharingEnabled(context.env)) { json(res, 403, { code: "sharing_disabled", error: `Sharing is turned off on this console (${SHARING_ENV}).` }); return true; }
    const config = url.searchParams.get("config");
    const { configPath, dir } = runsLocation(context.root, config);
    if (!configVisible(configPath, teams)) { notFound(); return true; }
    const body = await readJsonObject<Record<string, unknown>>(req, MAX_PUBLISH_BYTES);
    const rawRun = body["run"];
    const sentId = typeof rawRun === "object" && rawRun !== null && !Array.isArray(rawRun) ? (rawRun as Record<string, unknown>)["id"] : undefined;
    if (runHidden(dir, sentId)) { notFound(); return true; }
    try {
      const owner = configTeam(configPath);
      const published = publishRun(dir, body, nodeHistoryFs, "team" in owner ? owner.team : undefined);
      const path = runPagePath(published.id, config);
      json(res, published.status, { id: published.id, path, ...(context.publicOrigin ? { url: new URL(path, context.publicOrigin).href } : {}) });
    } catch (error) {
      if (error instanceof PublishError) { json(res, error.status, { error: error.message }); return true; }
      throw error;
    }
    return true;
  }

  if (route === "runs" && method === "POST") {
    const { handleRunUpload } = await import("./redteam-upload.js");
    await handleRunUpload(req, res, context.root, teams);
    return true;
  }
  // Import of one run file chosen in the browser (an exported run, a results file or another eval tool's results export). The file is data only: it is
  // parsed as JSON, checked, redacted and written to .redteam/runs under a run id; nothing in it decides a path. Same right as rename.
  if (route === "runs/import") {
    if (method !== "POST") throw new WebRequestError("Use POST with the file's text.", 405);
    const { configPath, dir } = runsLocation(context.root, url.searchParams.get("config"));
    if (!configVisible(configPath, teams)) { notFound(); return true; }
    const body = await readJsonObject<Record<string, unknown>>(req, MAX_IMPORT_BODY);
    if (typeof body["text"] !== "string") throw new WebRequestError("text must be the file's content.", 400);
    for (const flag of ["newId", "force"] as const) if (body[flag] !== undefined && typeof body[flag] !== "boolean") throw new WebRequestError(`${flag} must be true or false.`, 400);
    if (body["newId"] === true && body["force"] === true) throw new WebRequestError("Send newId or force, not both.", 400);
    if (teams !== null) {
      let top: Record<string, unknown> = {};
      try { const parsed = JSON.parse(body["text"]) as unknown; if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) top = parsed as Record<string, unknown>; } catch { /* importRun reports parse error */ }
      if (body["newId"] !== true && runHidden(dir, top["id"])) { notFound(); return true; }
      // An exported run keeps its team on import: only a member of that team may bring it in.
      if (typeof top["team"] === "string") assertMayOwn(top["team"], teams);
    }
    const name = typeof body["name"] === "string" ? basename(body["name"].slice(0, 200)) : "upload.json";
    // The same results file imported twice would be a second copy of one run; say which run it is instead (newId keeps both).
    if (body["newId"] !== true && body["force"] !== true) {
      const existing = importedCopyOf(dir, body["text"], text => redact(text, ""), id => teams !== null && runHidden(dir, id));
      if (existing) { json(res, 409, { error: `This file is already imported as ${existing}.`, existing }); return true; }
    }
    // The run belongs to the config's team, never to a team named in the file; a replaced run keeps the team it had.
    const owner = configTeam(configPath);
    let team = "team" in owner ? owner.team : undefined;
    if (body["force"] === true && body["newId"] !== true) {
      let targetId: unknown;
      try { const parsed = JSON.parse(body["text"]) as unknown; if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) targetId = (parsed as Record<string, unknown>)["id"]; } catch { /* importRun reports parse error */ }
      const existing = typeof targetId === "string" && RUN_ID.test(targetId) ? loadRun(dir, targetId) : undefined;
      if (existing && "run" in existing && existing.run.team) team = existing.run.team;
    }
    try {
      const done = importRun(body["text"], { dir, fs: nodeHistoryFs, redact: text => redact(text, ""), sourceName: name, team: team ?? null, ...(body["newId"] === true ? { newId: true } : {}), ...(body["force"] === true ? { force: true } : {}) });
      json(res, 200, { id: done.id, kind: done.kind, source: done.source, replaced: done.replaced });
    } catch (error) {
      if (error instanceof HistoryError) { json(res, /already in the history/.test(error.message) ? 409 : 400, { error: error.message }); return true; }
      throw error;
    }
    return true;
  }

  // Rename (description and tags) and delete of one saved run. The permission table gives these the same right as triage.
  const manage = /^runs\/([^/]+)$/.exec(route);
  if (manage && (method === "PATCH" || method === "DELETE")) {
    const id = manage[1]!;
    if (!RUN_ID.test(id)) { json(res, 404, { error: "not a run id" }); return true; }
    const { configPath, dir } = runsLocation(context.root, url.searchParams.get("config"));
    if (!configVisible(configPath, teams)) { notFound(); return true; }
    const loaded = loadRun(dir, id);
    if ("run" in loaded && !teamVisible(loaded.run.team, teams)) { notFound(); return true; }
    if (!("run" in loaded)) { json(res, teams === null ? loaded.status : 404, { error: teams === null ? loaded.error : "Not found" }); return true; }
    try {
      if (method === "DELETE") {
        const reviewsDir = resolveInProject(context.root, join(dirname(configPath), ".redteam", "reviews"), "reviews directory", { followLeaf: true });
        json(res, 200, { deleted: deleteRun(dir, id, { reviewsDir }) });
        return true;
      }
      const body = await readJsonObject<Record<string, unknown>>(req, MAX_LABEL_BYTES);
      if (body["description"] === undefined && body["tags"] === undefined) throw new WebRequestError("Send a description, tags or both.", 400);
      if (body["description"] !== undefined && typeof body["description"] !== "string") throw new WebRequestError("description must be text.", 400);
      labelRun(dir, id, { ...(typeof body["description"] === "string" ? { description: body["description"] } : {}), ...(body["tags"] !== undefined ? { tags: body["tags"] as Record<string, string>, replaceTags: true } : {}) }, { fs: nodeHistoryFs, redact: text => redact(text, "") });
      const after = loadRun(dir, id);
      json(res, 200, { id, ...("run" in after ? runLabels({ description: after.run.description, tags: after.run.tags }) : {}) });
    } catch (error) {
      if (error instanceof HistoryError || error instanceof LabelError) { json(res, 400, { error: error.message }); return true; }
      throw error;
    }
    return true;
  }
  if (!reading) throw new WebRequestError("The red-team run views are read-only.", 405);
  const { configPath, dir } = runsLocation(context.root, url.searchParams.get("config"));
  if (route === "runs") {
    const wanted = teamFilter(url);
    const filtered = teams !== null || wanted !== null;
    const list = listRuns(dir, filtered ? run => teamVisible(run.team, teams) && (wanted === null || run.team === wanted) : undefined);
    json(res, 200, { dir, configPath, configExists: existsSync(configPath) && configVisible(configPath, teams), ...list });
    return true;
  }
  if (route === "library") {
    const { buildLibrary } = await import("./redteam-library.js");
    if (!configVisible(configPath, teams)) {
      json(res, 200, { prompts: [], datasets: [], runs: 0, skipped: [], truncated: false });
      return true;
    }
    json(res, 200, buildLibrary(dir, teams !== null ? run => teamVisible(run.team, teams) : undefined));
    return true;
  }
  const one = /^runs\/([^/]+)(\/export|\/trace)?$/.exec(route);
  if (one) {
    const loaded = loadRun(dir, one[1]!);
    if ("run" in loaded && !teamVisible(loaded.run.team, teams)) { notFound(); return true; }
    if (!("run" in loaded)) { json(res, teams === null ? loaded.status : 404, { error: teams === null ? loaded.error : "Not found" }); return true; }
    if (!one[2]) { json(res, 200, loaded.run); return true; }
    if (one[2] === "/trace") {
      const traceId = url.searchParams.get("id") ?? "";
      if (!TRACE_ID.test(traceId)) { json(res, 400, { error: "id must be a trace id (32 lowercase hex characters)" }); return true; }
      const trace = runTrace(dir, loaded.run, traceId);
      if (!trace) { json(res, 404, { error: "This run has no trace with that id." }); return true; }
      json(res, 200, trace);
      return true;
    }
    const format = url.searchParams.get("format") ?? "json";
    if (!(EXPORT_FORMATS as readonly string[]).includes(format)) { json(res, 400, { error: `format must be one of: ${EXPORT_FORMATS.join(", ")}` }); return true; }
    if (format === "reviews") {
      // The triage export: the reviews file sits in `.redteam/reviews` beside the runs folder (redteam-review-routes.ts).
      const reviewsDir = resolveInProject(context.root, join(dirname(configPath), ".redteam", "reviews"), "reviews directory", { followLeaf: true });
      let file;
      try { file = loadReviews(reviewsDir, loaded.run.id); } catch (error) {
        if (error instanceof ReviewFileError) { json(res, 422, { error: error.message }); return true; }
        throw error;
      }
      download(res, reviewsCsv(loaded.run, file), "reviews", loaded.run.id);
      return true;
    }
    const body = await exportRun(dir, loaded.run, format as Exclude<ExportFormat, "reviews">, url.searchParams.get("escape") === "json" ? { jsonEscape: true } : {});
    if (body === undefined && format === "config") { json(res, 404, { error: "This run has no config snapshot; runs saved before snapshots were added do not." }); return true; }
    if (body === undefined) { json(res, 400, { error: `${format} export is not available for ${loaded.run.kind} runs` }); return true; }
    download(res, body, format as ExportFormat, loaded.run.id);
    return true;
  }
  if (route === "compare") {
    const a = url.searchParams.get("a") ?? ""; const b = url.searchParams.get("b") ?? "";
    if (!RUN_ID.test(a) || !RUN_ID.test(b)) { json(res, 400, { error: "a and b must be run ids" }); return true; }
    const left = loadRun(dir, a); const right = loadRun(dir, b);
    if (teams !== null && (!("run" in left) || !("run" in right) || !teamVisible(left.run.team, teams) || !teamVisible(right.run.team, teams))) { notFound(); return true; }
    if (!("run" in left)) { json(res, left.status, { error: `a: ${left.error}` }); return true; }
    if (!("run" in right)) { json(res, right.status, { error: `b: ${right.error}` }); return true; }
    if (left.run.kind !== right.run.kind) { json(res, 400, { error: "only runs of the same kind can be compared" }); return true; }
    json(res, 200, compareRuns(left.run, right.run));
    return true;
  }
  json(res, 404, { error: "Not found" });
  return true;
}
