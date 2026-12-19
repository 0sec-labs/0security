/**
 * Dataset routes of the web console (/api/redteam/datasets/...): list, create, read, update, duplicate and delete datasets and their
 * cases, import (CSV, TSV, JSON, JSONL, YAML through the dataset loader's parsers), export, version history and diffs, and "add to
 * dataset" from a result of a saved run.
 *
 * Datasets live in `.redteam/datasets/<name>.jsonl` next to the config (`?config=`, default redteam.yaml), inside the project folder,
 * in the row form `redteam evals` reads, so a config case with `dataset: .redteam/datasets/<name>.jsonl` runs the same file from CI.
 * The folder is resolved like the reviews folder (no path leaves the project, also not through a symbolic link) and a dataset is only
 * ever named by a lower-case word, never by a path. Writes sit behind the console's guards (bound Host, same Origin, the per-session
 * control token, browser-only for the engine bearer, team roles and enterprise/src/rbac/routes.ts).
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  checkDatasetName, DATASET_EXPORT_FORMATS, datasetConfigPath, DatasetStore, DatasetStoreError, exportCases, importCases,
  normalizeCase, type DatasetCase, type DatasetExportFormat,
} from "@0/engine";
import { WebRequestError, json, readJsonObject } from "./dashboard-http.js";
import { resolveInProject, runsLocation, type RedteamRouteContext } from "./redteam-routes.js";
import { loadRun, RUN_ID, type Row, type RunView } from "./redteam-store.js";
import { configVisible, memberTeamsOf, teamVisible } from "./redteam-teams.js";
import { authorName } from "./redteam-reviews.js";

const MAX_BODY = 2 * 1024 * 1024;
/** An import carries the file's text inside a JSON string; escaping can double it. The loader caps the text itself at 1 MB. */
const MAX_IMPORT_BODY = 2 * 1024 * 1024 + 64 * 1024;
const MAX_CONFIG_BYTES = 1024 * 1024;
const NOTE_MAX = 200;
const EXPORT_TYPES: Record<DatasetExportFormat, string> = { jsonl: "application/x-ndjson", json: "application/json", csv: "text/csv" };

/** `.redteam/datasets` beside the config, inside the project folder. */
export function datasetsLocation(root: string, config: string | null): { configPath: string; dir: string } {
  const { configPath } = runsLocation(root, config);
  return { configPath, dir: resolveInProject(root, join(dirname(configPath), ".redteam", "datasets"), "datasets directory", { followLeaf: true }) };
}

const segment = (value: string): string => { try { return decodeURIComponent(value); } catch { throw new WebRequestError("Bad path.", 400); } };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string | undefined => typeof value === "string" ? value.slice(0, max) : undefined;

/** Case ids of the config that name each stored dataset (`dataset: .redteam/datasets/<name>.jsonl`), by dataset name. */
export function datasetUsers(configPath: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let raw: unknown;
  try {
    const stat = lstatSync(configPath);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return out;
    raw = parseYaml(readFileSync(configPath, "utf8"), { maxAliasCount: 20 });
  } catch { return out; }
  const cases = isObject(raw) && isObject(raw["evals"]) && Array.isArray(raw["evals"]["cases"]) ? raw["evals"]["cases"] : [];
  for (const item of cases) {
    if (!isObject(item) || typeof item["dataset"] !== "string" || typeof item["id"] !== "string") continue;
    const match = /^(?:\.\/)?\.redteam[\\/]datasets[\\/]([a-z0-9][a-z0-9_-]{0,63})\.jsonl$/.exec(item["dataset"].trim());
    if (match) (out[match[1]!] ??= []).push(item["id"].slice(0, 100));
  }
  return out;
}

const FAIL_LINE = /^fail ([a-z0-9-]+): /;
/** The reply in a row's detail (the lines after "Reply:"). */
const replyOf = (row: Pick<Row, "detail">): string => { const at = row.detail.indexOf("Reply:"); return at < 0 ? "" : row.detail.slice(at + 1).join("\n"); };
const clip = (value: string, max: number): string => value.length > max ? value.slice(0, max) : value;
const stringVars = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (isObject(value)) for (const [key, item] of Object.entries(value)) if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") out[key] = clip(String(item), 4000);
  return out;
};

/**
 * A regression case from one result of a saved run: the case's variables from the run's config snapshot (or the sent input as `input`
 * when the case came from a dataset row or the run kept no snapshot), the assertions of the case that failed (from the snapshot, matched
 * by type), and the reply, run, case and target as metadata so the failing example stays with the case. Assertions that cannot be
 * recovered are left for the person to add; the answer says so.
 */
export function regressionCase(run: RunView, row: Row, expected?: string): { case: DatasetCase; notes: string[] } {
  const notes: string[] = [];
  let snapshot: Record<string, unknown> | undefined;
  if (run.configYaml) { try { const parsed = parseYaml(run.configYaml, { maxAliasCount: 20 }) as unknown; if (isObject(parsed)) snapshot = parsed; } catch { snapshot = undefined; } }
  const evals = snapshot && isObject(snapshot["evals"]) ? snapshot["evals"] : undefined;
  const fromRow = /#\d+$/.test(row.test);
  const declared = run.kind === "eval" && evals && Array.isArray(evals["cases"]) ? evals["cases"].find(item => isObject(item) && item["id"] === row.test.replace(/#\d+$/, "")) as Record<string, unknown> | undefined : undefined;
  let vars = declared && !fromRow ? stringVars(declared["vars"]) : {};
  if (!Object.keys(vars).length) {
    vars = row.input ? { input: clip(row.input, 4000) } : {};
    notes.push(fromRow ? "The case came from a dataset row, which the run does not keep; the sent input is stored as `input`." : "The run kept no variables for this case; the sent input is stored as `input`.");
  }
  const correction = expected?.trim() ? expected : undefined;
  // Wrapped datasets read vars.expected before the top-level answer. Keep a single source of truth.
  if (correction !== undefined) delete vars["expected"];
  const failed = new Set(row.detail.map(line => FAIL_LINE.exec(line)?.[1]).filter((kind): kind is string => Boolean(kind)));
  const pool = [...(declared && Array.isArray(declared["assert"]) ? declared["assert"] : []), ...(evals && isObject(evals["datasets"]) && Array.isArray(evals["datasets"]["assert"]) ? evals["datasets"]["assert"] : [])];
  const assert: Record<string, unknown>[] = [];
  // An explicit correction replaces recovered checks, which may still expect the old answer.
  if (correction !== undefined) assert.push({ type: "equals", value: "{{expected}}" });
  else for (const entry of pool) {
    if (!isObject(entry) || typeof entry["type"] !== "string" || !failed.has(entry["type"])) continue;
    try { assert.push(...(normalizeCase({ vars: { x: "x" }, assert: [entry] }).assert ?? [])); } catch { /* a masked or invalid snapshot entry is skipped */ }
  }
  if (!assert.length) notes.push(failed.size ? `The failed assertion (${[...failed].join(", ")}) could not be read from the run's config; add one.` : "No failed assertion was recorded; add one.");
  const reply = replyOf(row);
  const metadata: Record<string, string> = { source_run: run.id, source_case: clip(row.test, 200), ...(row.target ? { source_target: clip(row.target, 200) } : {}), ...(row.strategy ? { source_prompt: clip(row.strategy, 200) } : {}), ...(reply ? { failing_reply: clip(reply, 4000) } : {}) };
  const trace = run.production?.traces.find(t => t.traceId === row.test)?.traceId ?? row.traceId;
  if (trace) metadata["source_trace"] = clip(trace, 200);
  const item: DatasetCase = { ...(correction !== undefined ? { expected: correction } : {}), vars: Object.keys(vars).length ? vars : { input: "" }, description: clip(`Regression: ${row.title || row.test}${row.target ? ` on ${row.target}` : ""} failed in run ${run.id}`, 500), tags: ["regression"], metadata, ...(assert.length ? { assert: assert.slice(0, 20) } : {}) };
  return { case: normalizeCase(item), notes };
}

function download(res: ServerResponse, body: string, name: string, format: DatasetExportFormat): void {
  const data = Buffer.from(body, "utf8");
  res.writeHead(200, {
    "Content-Type": `${EXPORT_TYPES[format]}; charset=utf-8`, "Content-Disposition": `attachment; filename="${name}.${format}"`,
    "Content-Length": data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  res.end((res.req as IncomingMessage | undefined)?.method === "HEAD" ? undefined : data);
}

const caseIndex = (value: string, length: number): number => {
  const index = /^\d{1,4}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(index) || index < 0 || index >= length) throw new DatasetStoreError(`no case ${value.slice(0, 10)}`, 404);
  return index;
};
const baseHashOf = (body: Record<string, unknown>): string | undefined => {
  if (body["baseHash"] === undefined) return undefined;
  if (typeof body["baseHash"] !== "string" || !/^[0-9a-f]{64}$/.test(body["baseHash"])) throw new DatasetStoreError("baseHash must be the 64-character hash the edit started from");
  return body["baseHash"];
};

/** Answers /api/redteam/datasets and /api/redteam/datasets/... and returns true, or returns false for any other path. */
export async function handleRedteamDatasetRequest(req: IncomingMessage, res: ServerResponse, url: URL, context: RedteamRouteContext): Promise<boolean> {
  const match = /^\/api\/redteam\/datasets(?:\/(import|[^/]+)(?:\/(cases|duplicate|export|history|diff|from-result|versions)(?:\/([^/]+))?)?)?\/?$/.exec(url.pathname);
  if (!match) return false;
  const method = req.method ?? "GET";
  const reading = method === "GET" || method === "HEAD";
  const config = url.searchParams.get("config");
  const { configPath, dir } = datasetsLocation(context.root, config);
  const teams = memberTeamsOf(context, req);
  if (teams !== null && !configVisible(configPath, teams)) { json(res, 404, { error: "Not found" }); return true; }
  const store = new DatasetStore(dir);
  const by = authorName(context.actor?.(req));
  const [, first, sub, third] = match;
  try {
    if (!first) {
      if (reading) {
        const users = datasetUsers(configPath);
        json(res, 200, { dir: ".redteam/datasets", configPath, configExists: existsSync(configPath), datasets: store.list().map(item => ({ ...item, usedBy: users[item.name] ?? [] })) });
        return true;
      }
      if (method !== "POST") throw new WebRequestError("Use GET to list datasets or POST to create one.", 405);
      const body = await readJsonObject<Record<string, unknown>>(req, MAX_BODY);
      const name = checkDatasetName(body["name"]);
      const saved = store.save(name, Array.isArray(body["cases"]) ? body["cases"] : [], { create: true, by, ...(text(body["note"], NOTE_MAX) ? { note: text(body["note"], NOTE_MAX)! } : { note: "created" }) });
      json(res, 201, { name, path: datasetConfigPath(name), ...saved });
      return true;
    }

    if (first === "import" && !sub) {
      if (method !== "POST") throw new WebRequestError("Use POST to import a dataset file.", 405);
      const body = await readJsonObject<Record<string, unknown>>(req, MAX_IMPORT_BODY);
      const name = checkDatasetName(body["name"]);
      if (typeof body["text"] !== "string" || typeof body["format"] !== "string") throw new DatasetStoreError("import needs the file's text and its format (csv, tsv, json, jsonl or yaml)");
      const mode = body["mode"] ?? "create";
      if (mode !== "create" && mode !== "append" && mode !== "replace") throw new DatasetStoreError("mode must be create, append or replace");
      const cases = importCases(body["format"], body["text"]);
      const note = `imported ${cases.length} ${cases.length === 1 ? "case" : "cases"} from ${body["format"].toLowerCase()}`;
      const saved = mode === "append" ? store.append(name, cases, { by, note }) : store.save(name, cases, { by, note, create: mode === "create" });
      json(res, mode === "create" ? 201 : 200, { name, path: datasetConfigPath(name), imported: cases.length, ...saved });
      return true;
    }

    const name = checkDatasetName(segment(first));
    if (!sub) {
      if (reading) { json(res, 200, { ...store.read(name), usedBy: datasetUsers(configPath)[name] ?? [] }); return true; }
      if (method === "PUT") {
        const body = await readJsonObject<Record<string, unknown>>(req, MAX_BODY);
        if (!Array.isArray(body["cases"])) throw new DatasetStoreError("cases must be a list");
        if (!store.exists(name)) throw new DatasetStoreError(`dataset '${name}' does not exist`, 404);
        const baseHash = baseHashOf(body); const note = text(body["note"], NOTE_MAX);
        json(res, 200, { name, ...store.save(name, body["cases"], { by, ...(baseHash ? { baseHash } : {}), ...(note ? { note } : {}) }) });
        return true;
      }
      if (method === "DELETE") { store.remove(name); json(res, 200, { name, deleted: true }); return true; }
      throw new WebRequestError("Use GET, PUT or DELETE on a dataset.", 405);
    }

    if (sub === "cases") {
      const doc = store.read(name);
      if (third === undefined) {
        if (reading) { json(res, 200, { name, hash: doc.hash, cases: doc.cases }); return true; }
        if (method !== "POST") throw new WebRequestError("Use POST to add a case.", 405);
        const body = await readJsonObject<Record<string, unknown>>(req, MAX_BODY);
        const added = Array.isArray(body["cases"]) ? body["cases"] : [body["case"]];
        const baseHash = baseHashOf(body);
        json(res, 200, { name, ...store.append(name, added, { by, note: `added ${added.length} ${added.length === 1 ? "case" : "cases"}`, ...(baseHash ? { baseHash } : {}) }) });
        return true;
      }
      const index = caseIndex(segment(third), doc.cases.length);
      if (reading) { json(res, 200, { name, hash: doc.hash, index, case: doc.cases[index] }); return true; }
      const body: Record<string, unknown> = method === "PUT" ? await readJsonObject<Record<string, unknown>>(req, MAX_BODY)
        : method === "DELETE" ? await readJsonObject<Record<string, unknown>>(req, MAX_BODY).catch((): Record<string, unknown> => ({})) : {};
      const baseHash = baseHashOf(body);
      if (method === "PUT") {
        const next = doc.cases.map((item, i) => (i === index ? body["case"] : item));
        json(res, 200, { name, index, ...store.save(name, next, { by, note: `edited case ${index + 1}`, ...(baseHash ? { baseHash } : {}) }) });
        return true;
      }
      if (method === "DELETE") {
        json(res, 200, { name, index, ...store.save(name, doc.cases.filter((_item, i) => i !== index), { by, note: `deleted case ${index + 1}`, ...(baseHash ? { baseHash } : {}) }) });
        return true;
      }
      throw new WebRequestError("Use GET, PUT or DELETE on a case.", 405);
    }

    if (third !== undefined && sub !== "versions") { json(res, 404, { error: "Not found" }); return true; }
    if (sub === "duplicate") {
      if (method !== "POST") throw new WebRequestError("Use POST to duplicate a dataset.", 405);
      const body = await readJsonObject<Record<string, unknown>>(req, MAX_BODY);
      const to = checkDatasetName(body["name"]);
      json(res, 201, { name: to, path: datasetConfigPath(to), ...store.duplicate(name, to, by) });
      return true;
    }
    if (sub === "export") {
      if (!reading) throw new WebRequestError("Use GET to export a dataset.", 405);
      const format = (url.searchParams.get("format") || "jsonl") as DatasetExportFormat;
      if (!DATASET_EXPORT_FORMATS.includes(format)) throw new DatasetStoreError(`format must be one of: ${DATASET_EXPORT_FORMATS.join(", ")}`);
      download(res, exportCases(store.read(name).cases, format), name, format);
      return true;
    }
    if (sub === "history") {
      if (!reading) throw new WebRequestError("Use GET to read the history.", 405);
      const doc = store.exists(name) ? store.read(name) : undefined;
      if (!doc) throw new DatasetStoreError(`dataset '${name}' does not exist`, 404);
      json(res, 200, { name, current: doc.hash, versions: store.history(name) });
      return true;
    }
    if (sub === "versions") {
      if (!reading) throw new WebRequestError("Use GET to read a version.", 405);
      if (third === undefined) { json(res, 404, { error: "Not found" }); return true; }
      json(res, 200, store.version(name, segment(third)));
      return true;
    }
    if (sub === "diff") {
      if (!reading) throw new WebRequestError("Use GET to compare versions.", 405);
      json(res, 200, store.diff(name, url.searchParams.get("a") || "current", url.searchParams.get("b") || "current"));
      return true;
    }
    // from-result
    if (method !== "POST") throw new WebRequestError("Use POST to add a result to a dataset.", 405);
    const body = await readJsonObject<Record<string, unknown>>(req, 16 * 1024);
    const runId = typeof body["runId"] === "string" ? body["runId"] : "";
    const key = typeof body["key"] === "string" ? body["key"] : "";
    if (!RUN_ID.test(runId)) { json(res, 404, { error: "not a run id" }); return true; }
    const loaded = loadRun(runsLocation(context.root, config).dir, runId);
    if (!("run" in loaded) || !teamVisible(loaded.run.team, teams)) { json(res, 404, { error: "Not found" }); return true; }
    const row = loaded.run.rows.find(item => item.key === key);
    if (!row) { json(res, 404, { error: "not a result of this run" }); return true; }
    const expected = body["expected"];
    if (expected !== undefined && typeof expected !== "string") throw new DatasetStoreError("Expected answer must be text.");
    const built = regressionCase(loaded.run, row, expected);
    const saved = store.append(name, [built.case], { by, create: body["create"] === true, note: `regression case from run ${runId}` });
    json(res, saved.created ? 201 : 200, { name, path: datasetConfigPath(name), ...saved, case: built.case, notes: built.notes });
    return true;
  } catch (error) {
    if (error instanceof DatasetStoreError) { json(res, error.status, { error: error.message }); return true; }
    throw error;
  }
}
