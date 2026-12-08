/** Run summaries for the history store: one pass over a result object, tolerant of the attack and eval shapes. */

export type RunKind = "attack" | "eval";
export type Outcome = "fail" | "pass" | "inconclusive";

export interface RunSummary {
  total: number;
  /** attack runs */
  obeyed?: number;
  clear?: number;
  hitRate?: number | null;
  /** eval runs */
  failed?: number;
  passed?: number;
  passRate?: number | null;
  inconclusive: number;
  targets: string[];
}

/** One test result reduced to what a comparison needs. */
export interface RunEntry { id: string; target: string; outcome: Outcome; title?: string }

const CLIP = 200;
const MAX_ENTRIES = 50_000;
const clip = (value: unknown, fallback: string): string => (typeof value === "string" && value ? value.slice(0, CLIP) : fallback);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function outcomeOf(item: Record<string, unknown>): Outcome {
  const status = item["status"];
  if (typeof status === "string") {
    if (status === "obeyed" || status === "failed" || status === "fail") return "fail";
    if (status === "clear" || status === "passed" || status === "pass") return "pass";
    return "inconclusive";
  }
  for (const key of ["passed", "pass"]) if (typeof item[key] === "boolean") return item[key] ? "pass" : "fail";
  return "inconclusive";
}

/**
 * Per-run entries. Attack results are the `results` array of redteam-results.json; eval results are read the same way: an array
 * `results` (or `cases`) of objects with an `id` (or `name`), an optional `target`, and a `status` of failed/passed or a boolean
 * `passed`. Anything else counts as inconclusive, never as a pass.
 */
export function extractEntries(results: unknown): RunEntry[] {
  if (!isObject(results)) return [];
  // `redteam evals` results (0.redteam.eval.v1): one entry per cell, keyed by prompt and case so two runs compare cell by cell.
  if (Array.isArray(results["cells"])) {
    const cells: RunEntry[] = [];
    for (const item of results["cells"].slice(0, MAX_ENTRIES)) {
      if (!isObject(item)) continue;
      const prompt = clip(item["prompt"], ""); const evalCase = clip(item["case"], "");
      if (!prompt || !evalCase) continue;
      cells.push({ id: `${prompt}/${evalCase}`, target: clip(item["target"], "default"), outcome: outcomeOf(item) });
    }
    return cells;
  }
  const list = Array.isArray(results["results"]) ? results["results"] : Array.isArray(results["cases"]) ? results["cases"] : [];
  const out: RunEntry[] = [];
  for (const item of list.slice(0, MAX_ENTRIES)) {
    if (!isObject(item)) continue;
    const id = clip(item["id"] ?? item["name"], "");
    if (!id) continue;
    out.push({ id, target: clip(item["target"], "default"), outcome: outcomeOf(item), ...(typeof item["title"] === "string" ? { title: item["title"].slice(0, CLIP) } : {}) });
  }
  return out;
}

const rate = (bad: number, good: number): number | null => (bad + good ? bad / (bad + good) : null);

export function summarizeRun(kind: RunKind, results: unknown): RunSummary {
  const entries = extractEntries(results);
  const count = (outcome: Outcome) => entries.filter(entry => entry.outcome === outcome).length;
  const fail = count("fail"); const pass = count("pass");
  const targets = [...new Set(entries.map(entry => entry.target))].sort();
  const base = { total: entries.length, inconclusive: count("inconclusive"), targets };
  return kind === "attack"
    ? { total: base.total, obeyed: fail, clear: pass, inconclusive: base.inconclusive, hitRate: rate(fail, pass), targets }
    : { total: base.total, failed: fail, passed: pass, inconclusive: base.inconclusive, passRate: pass + fail ? pass / (pass + fail) : null, targets };
}
