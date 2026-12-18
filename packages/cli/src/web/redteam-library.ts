/**
 * The console's prompt and dataset library (GET /api/redteam/library): every prompt and every set of test cases seen across the
 * saved eval runs in `.redteam/runs`, keyed by a hash of their content, with the runs that used each one and their pass rates.
 * Read-only: it reads the same run files as the run list, through the same checks (run-id pattern, no symbolic links, size cap),
 * and every string it returns is cleaned, clipped and redacted again.
 *
 * A prompt is its template text from the run's config snapshot; a run saved without a snapshot only names its prompt ids, so those
 * are keyed by id instead (marked `templateSaved: false`). A dataset is the `evals.cases` list the config declared (inline cases
 * and dataset file paths); a dataset file's own rows are not stored in the run, so an edit to that file alone is not seen. Runs
 * without a snapshot fall back to the sorted case ids their cells name. Attack runs have no prompt templates and are not listed.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { redact } from "../commands/redteam-run.js";
import { checkFile, clip, failShare, LIMITS, parseRun, RUN_ID, type RunView } from "./redteam-store.js";

export const LIBRARY_LIMITS = { template: 8000, entries: 500, cases: 50, sources: 20 } as const;

/** One run's use of a prompt or dataset: the run and the counts of the cells that used it. */
export interface LibraryUse {
  id: string; createdAt: string; configFile: string; targets: string[];
  total: number; pass: number; fail: number; inconclusive: number;
  /** Share of conclusive cells that passed; null when none was conclusive. */
  passRate: number | null;
}
interface Tally { total: number; pass: number; fail: number; inconclusive: number; passRate: number | null }
export interface PromptEntry extends Tally {
  /** sha256 of the template (or of the id when no template was saved), first 16 hex characters. */
  hash: string;
  /** The prompt ids this content was used under, newest first. */
  ids: string[];
  template?: string; templateSaved: boolean;
  /** The runs that used it, newest first. */
  runs: LibraryUse[];
  lastUsed: string;
}
export interface DatasetEntry extends Tally {
  hash: string;
  /** Dataset file paths the cases name (empty for inline cases only). */
  sources: string[];
  /** Case ids as declared (or as seen in the cells), at most LIBRARY_LIMITS.cases. */
  cases: string[]; caseCount: number;
  /** Hashes of the prompts run against it. */
  prompts: string[];
  runs: LibraryUse[];
  lastUsed: string;
}
export interface Library { prompts: PromptEntry[]; datasets: DatasetEntry[]; runs: number; skipped: { id: string; reason: string }[]; truncated: boolean }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hashOf = (kind: string, text: string): string => createHash("sha256").update(`${kind}\0${text}`).digest("hex").slice(0, 16);
const safe = (value: unknown, max: number): string => redact(clip(value, max), "");

/** JSON with object keys sorted, so the same content always hashes the same. */
function canonical(value: unknown, depth = 0): string {
  if (depth > 20) return "null";
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], depth + 1)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function tally(cells: { status: string }[]): Tally {
  const count = (status: string) => cells.filter(cell => cell.status === status).length;
  const pass = count("pass"); const fail = count("fail");
  const rate = failShare(fail, pass);
  return { total: cells.length, pass, fail, inconclusive: count("inconclusive"), passRate: rate === null ? null : 1 - rate };
}
const add = (into: Tally, use: Tally): void => {
  into.total += use.total; into.pass += use.pass; into.fail += use.fail; into.inconclusive += use.inconclusive;
  const rate = failShare(into.fail, into.pass); into.passRate = rate === null ? null : 1 - rate;
};
const useOf = (run: RunView, counts: Tally): LibraryUse => ({ id: run.id, createdAt: run.createdAt, configFile: run.configFile, targets: run.targets, ...counts });

/** The snapshot's `evals` block, or undefined. */
const evalsOf = (file: Record<string, unknown>): Record<string, unknown> | undefined => (isObject(file["config"]) && isObject(file["config"]["evals"]) ? file["config"]["evals"] : undefined);

/** Template text per prompt id from the snapshot (raw, for hashing). */
function templates(evals: Record<string, unknown> | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const list = Array.isArray(evals?.["prompts"]) ? evals["prompts"] : [];
  for (const item of list.slice(0, LIMITS.axis)) if (isObject(item) && typeof item["id"] === "string" && typeof item["template"] === "string") out.set(clip(item["id"], 120), item["template"]);
  return out;
}

/** The run's dataset: its hash, the files it names and its case ids. */
function datasetOf(evals: Record<string, unknown> | undefined, run: RunView): { hash: string; sources: string[]; cases: string[] } {
  const declared = Array.isArray(evals?.["cases"]) ? evals["cases"].filter(isObject) : [];
  if (declared.length) {
    const sources = [...new Set(declared.map(item => safe(item["dataset"], 300)).filter(Boolean))].slice(0, LIBRARY_LIMITS.sources);
    return { hash: hashOf("cases", canonical(declared)), sources, cases: [...new Set(declared.map(item => safe(item["id"], 120)).filter(Boolean))] };
  }
  const cases = [...new Set(run.matrix?.cells.map(cell => cell.caseId) ?? [])].sort();
  return { hash: hashOf("case-ids", cases.join("\n")), sources: [], cases };
}

/** Reads one file as an eval run, or says why not; attack runs and production trace runs are `undefined` (skipped without a note). */
function readEval(dir: string, id: string): { run: RunView; file: Record<string, unknown> } | { error: string } | undefined {
  const check = checkFile(dir, id);
  if (!check.ok) return { error: check.reason };
  let text: string; let file: unknown;
  try { text = readFileSync(check.path, "utf8"); file = JSON.parse(text); } catch { return { error: "not JSON" }; }
  if (!isObject(file) || file["kind"] !== "eval") return undefined;
  // Production trace runs hold one case per live trace, not test content, so they are not prompts or datasets.
  if (isObject(file["tags"]) && file["tags"]["source"] === "production-traces") return undefined;
  try { return { run: parseRun(text, id), file }; } catch (error) { return { error: error instanceof Error ? error.message : "unreadable" }; }
}

/** The library of the runs directory. Runs are read newest first; an unreadable directory is an empty library. */
export function buildLibrary(dir: string, visible?: (run: RunView) => boolean): Library {
  const empty: Library = { prompts: [], datasets: [], runs: 0, skipped: [], truncated: false };
  let names: string[];
  try { names = readdirSync(dir); } catch { return empty; }
  if (names.length > LIMITS.dirEntries) return { ...empty, skipped: [{ id: "(directory)", reason: `more than ${LIMITS.dirEntries} entries; nothing was read` }], truncated: true };
  const ids = names.filter(name => name.endsWith(".json") && RUN_ID.test(name.slice(0, -5))).map(name => name.slice(0, -5)).sort().reverse();
  const prompts = new Map<string, PromptEntry>(); const datasets = new Map<string, DatasetEntry>();
  const library: Library = { ...empty, truncated: ids.length > LIMITS.runs };
  const blank = { total: 0, pass: 0, fail: 0, inconclusive: 0, passRate: null };
  for (const id of ids.slice(0, LIMITS.runs)) {
    const read = readEval(dir, id);
    if (!read) continue;
    if ("error" in read) { if (!visible) library.skipped.push({ id, reason: read.error }); continue; }
    const { run, file } = read;
    if (visible && !visible(run)) continue;
    const cells = run.matrix?.cells ?? [];
    library.runs++;
    const evals = evalsOf(file); const known = templates(evals);
    const dataset = datasetOf(evals, run);
    const promptHashes: string[] = [];
    for (const promptId of run.matrix?.prompts ?? []) {
      const raw = known.get(promptId);
      const hash = raw === undefined ? hashOf("id", promptId) : hashOf("template", raw);
      let entry = prompts.get(hash);
      if (!entry) {
        if (prompts.size >= LIBRARY_LIMITS.entries) { library.truncated = true; continue; }
        const template = raw === undefined ? undefined : safe(raw, LIBRARY_LIMITS.template);
        entry = { hash, ids: [], templateSaved: raw !== undefined, ...(template !== undefined ? { template } : {}), runs: [], lastUsed: run.createdAt, ...blank };
        prompts.set(hash, entry);
      }
      if (!entry.ids.includes(promptId)) entry.ids.push(promptId);
      const counts = tally(cells.filter(cell => cell.promptId === promptId));
      // A run that names the same template under two ids is one use; its counts add up.
      const last = entry.runs.at(-1);
      if (last?.id === run.id) add(last, counts); else entry.runs.push(useOf(run, counts));
      add(entry, counts);
      promptHashes.push(hash);
    }
    let set = datasets.get(dataset.hash);
    if (!set && datasets.size >= LIBRARY_LIMITS.entries) { library.truncated = true; continue; }
    if (!set) {
      set = { hash: dataset.hash, sources: dataset.sources, cases: dataset.cases.slice(0, LIBRARY_LIMITS.cases), caseCount: dataset.cases.length, prompts: [], runs: [], lastUsed: run.createdAt, ...blank };
      datasets.set(dataset.hash, set);
    }
    for (const hash of promptHashes) if (!set.prompts.includes(hash)) set.prompts.push(hash);
    const counts = tally(cells);
    set.runs.push(useOf(run, counts));
    add(set, counts);
  }
  return { ...library, prompts: [...prompts.values()], datasets: [...datasets.values()] };
}
