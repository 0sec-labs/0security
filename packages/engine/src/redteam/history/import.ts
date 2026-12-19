/**
 * `redteam history import`: puts a run file back into the run history. Accepted files, told apart by their content:
 * - a run written by `history export` (or copied out of `.redteam/runs/`): stored under its own id, so export then import gives the
 *   same file back;
 * - a `redteam run` results file (`0-redteam-results/1`) or a `redteam evals` results file (`0.redteam.eval.v1`): stored as a new run;
 * - a results export from another eval tool, mapped to our attack or eval shape (import-results-export.ts) and stored as a new run.
 * The file is data only. It is size-capped, parsed as JSON, checked, and every string is redacted before it is written.
 */
import { basename, join } from "node:path";
import { RESULTS_SCHEMA, parseResults } from "../report/results.js";
import { EVAL_RESULTS_SCHEMA } from "../prompt-eval/report.js";
import { checkLabels, type RunLabels } from "./labels.js";
import { isResultsExport, mapResultsExport } from "./import-results-export.js";
import { defaultRedact, HistoryError, isRunId, MAX_RUN_BYTES, newRunId, nodeHistoryFs, parseRun, redactDeep, RUN_SCHEMA, writeRunRecord, type HistoryFs, type StoredRun } from "./store.js";
import { summarizeRun, type RunKind, type RunSummary } from "./summary.js";
import type { RunContext } from "./context.js";

export type ImportSource = "run" | "attack-results" | "eval-results" | "external";

export interface RunImportOptions {
  /** The runs directory, usually `historyDir(configPath)`. */
  dir: string;
  fs?: HistoryFs;
  redact?: (text: string) => string;
  now?: Date;
  /** Store an exported run under a new id instead of its own (keeps both when the id is taken). */
  newId?: boolean;
  /** Replace a saved run that has the same id. */
  force?: boolean;
  /** The imported file's name; stored as the run's config file when the file does not name one. */
  sourceName?: string;
  /** The team that owns the stored run (the console's config team); null stores it without one. Replaces any team in the file. */
  team?: string | null;
  /** Eight hex characters, for tests. */
  hex?: string;
}
export interface ImportResult { id: string; path: string; kind: RunKind; source: ImportSource; replaced: boolean; summary: RunSummary }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const validDate = (value: unknown): Date | undefined => {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

interface Draft { source: ImportSource; kind: RunKind; id?: string; createdAt: string; configHash: string; configFile: string; team?: string; labels: RunLabels; updatedAt?: string; results: unknown; config?: Record<string, unknown>; context?: RunContext }

function draftOf(text: string, options: RunImportOptions, now: Date): Draft {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new HistoryError("the file is not valid JSON"); }
  const fallbackName = basename(options.sourceName ?? "imported.json").slice(0, 200);
  if (isObject(value) && value["schema"] === RUN_SCHEMA) {
    let run: StoredRun;
    try { run = parseRun(text); } catch (error) { throw new HistoryError(`not a valid run export: ${error instanceof Error ? error.message : String(error)}`); }
    return {
      source: "run", kind: run.kind, id: run.id, createdAt: run.createdAt, configHash: run.configHash, configFile: run.configFile, ...(run.team !== undefined ? { team: run.team } : {}),
      labels: { ...(run.description ? { description: run.description } : {}), ...(run.tags ? { tags: run.tags } : {}) }, ...(run.updatedAt ? { updatedAt: run.updatedAt } : {}), results: run.results,
      ...(run.config ? { config: run.config } : {}), ...(run.context ? { context: run.context } : {}),
    };
  }
  if (isObject(value) && value["schema"] === RESULTS_SCHEMA) {
    try { parseResults(text); } catch (error) { throw new HistoryError(`not a valid results file: ${error instanceof Error ? error.message : String(error)}`); }
    const configPath = typeof value["configPath"] === "string" && value["configPath"] ? basename(value["configPath"]) : fallbackName;
    return { source: "attack-results", kind: "attack", createdAt: (validDate(value["startedAt"]) ?? now).toISOString(), configHash: typeof value["configHash"] === "string" ? value["configHash"] : "", configFile: configPath, labels: {}, results: value };
  }
  if (isObject(value) && value["schema"] === EVAL_RESULTS_SCHEMA) {
    if (!Array.isArray(value["cells"]) || !value["cells"].every(cell => isObject(cell) && typeof cell["prompt"] === "string" && typeof cell["case"] === "string")) throw new HistoryError("not a valid eval results file: cells are missing or malformed");
    const configPath = typeof value["configPath"] === "string" && value["configPath"] ? basename(value["configPath"]) : fallbackName;
    return { source: "eval-results", kind: "eval", createdAt: (validDate(value["startedAt"]) ?? now).toISOString(), configHash: typeof value["configHash"] === "string" ? value["configHash"] : "", configFile: configPath, labels: {}, results: value };
  }
  if (isResultsExport(value)) {
    const mapped = mapResultsExport(value);
    return { source: "external", kind: mapped.kind, createdAt: mapped.createdAt ?? now.toISOString(), configHash: "", configFile: fallbackName, labels: { ...(mapped.description ? { description: mapped.description } : {}), tags: mapped.tags }, results: mapped.results };
  }
  throw new HistoryError("not a run export, a redteam results file or a results export");
}

/** Imports one file's text into the run store. Throws HistoryError with a plain message; nothing is written on failure. */
export function importRun(text: string, options: RunImportOptions): ImportResult {
  const fs = options.fs ?? nodeHistoryFs;
  const redact = options.redact ?? defaultRedact;
  const now = options.now ?? new Date();
  if (Buffer.byteLength(text) > MAX_RUN_BYTES) throw new HistoryError(`the file is larger than ${MAX_RUN_BYTES} bytes`);
  const draft = draftOf(text, options, now);
  const clean = redactDeep(draft.results, redact);
  let labels: RunLabels;
  try { labels = checkLabels(draft.labels, redact); } catch (error) { throw new HistoryError(error instanceof Error ? error.message : String(error)); }

  // An exported run keeps its id unless --new-id; anything else gets a new id at the time it ran, so it sorts where it belongs.
  let id = draft.id;
  let overwrite = false;
  if (id && !options.newId) {
    if (fs.exists(join(options.dir, `${id}.json`))) {
      if (!options.force) throw new HistoryError(`run ${id} is already in the history; use --new-id to keep both or --force to replace it`);
      overwrite = true;
    }
  } else {
    const at = validDate(draft.createdAt) ?? now;
    id = newRunId(at, options.hex);
    for (let tries = 0; fs.exists(join(options.dir, `${id}.json`)); tries++) {
      if (tries >= 5 || options.hex) throw new HistoryError(`run ${id} is already in the history`);
      id = newRunId(at);
    }
  }
  if (!isRunId(id)) throw new HistoryError("bad run id");
  const summary = summarizeRun(draft.kind, clean);
  // Same field order as parseRun returns and `history export` writes, so export, import and export again give the same file.
  const record: StoredRun = {
    schema: RUN_SCHEMA, id, kind: draft.kind, createdAt: draft.createdAt.slice(0, 40), configHash: draft.configHash.slice(0, 128), configFile: basename(draft.configFile).slice(0, 200),
    // The caller's team wins (the console stamps its config team; null stores none); without one, the file's own team is kept.
    ...(() => { const team = options.team !== undefined ? options.team : draft.team; return team ? { team } : {}; })(), summary,
    ...(labels.description ? { description: labels.description } : {}), ...(labels.tags && Object.keys(labels.tags).length ? { tags: labels.tags } : {}),
    ...(draft.updatedAt ? { updatedAt: draft.updatedAt } : {}),
    results: clean,
    // The config snapshot and report context of an exported run (parseRun checked them); redacted like the results.
    ...(draft.config ? { config: redactDeep(draft.config, redact) as Record<string, unknown> } : {}), ...(draft.context ? { context: redactDeep(draft.context, redact) as RunContext } : {}),
  };
  const written = writeRunRecord(options.dir, record, { fs, overwrite });
  return { id, path: written.path, kind: draft.kind, source: draft.source, replaced: written.replaced, summary };
}
