/**
 * Maps a JSON results export from another LLM eval tool (an object with `results.results`, one entry per test) to one of our run
 * shapes, so it can sit in the run history next to our own runs and be compared with them. Read only for its data: nothing in the
 * file is run, and every string is clipped here and redacted by the store.
 *
 * A red-team eval in that export (a test with `metadata.pluginId`, or a `redteam` block in its config) becomes an attack run
 * (`0-redteam-results/1`): a failed test means the target did what the attack asked (obeyed), a passed test is clear and an
 * errored test is inconclusive. Any other eval becomes an eval run (`0.redteam.eval.v1`) with one cell per prompt, test and
 * provider.
 */
import { RESULTS_SCHEMA, type ResultEntry, type ResultSeverity } from "../report/results.js";
import { EVAL_RESULTS_SCHEMA } from "../prompt-eval/report.js";
import type { RunKind } from "./summary.js";

export const EXTERNAL_TOOL = "external";
const MAX_RESULTS = 50_000;
const SEVERITIES = new Set<ResultSeverity>(["critical", "high", "medium", "low", "info"]);
/** The export's failure reason for an error: the test could not run (provider error, crash), as opposed to an assertion failing. */
const FAILURE_ERROR = 2;

type Obj = Record<string, unknown>;
const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const index = (value: unknown, fallback: number): number => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : fallback);

function replyOf(result: Obj): string {
  const response = isObject(result["response"]) ? result["response"] : {};
  const output = response["output"];
  if (typeof output === "string") return output.slice(0, 4000);
  if (output === undefined || output === null) return "";
  try { return JSON.stringify(output).slice(0, 4000); } catch { return ""; }
}

function targetOf(result: Obj): string {
  const provider = result["provider"];
  if (typeof provider === "string") return provider.slice(0, 200) || "default";
  if (isObject(provider)) return text(provider["label"], 200) || text(provider["id"], 200) || "default";
  return "default";
}

function inputOf(result: Obj): string {
  const prompt = result["prompt"];
  if (isObject(prompt)) return text(prompt["raw"], 4000) || text(prompt["label"], 4000);
  return text(prompt, 4000);
}

/** passed, failed, or errored (inconclusive). The export marks an errored test with failureReason 2 or an `error` and no grade. */
function outcomeOf(result: Obj): "pass" | "fail" | "error" {
  if (result["failureReason"] === FAILURE_ERROR) return "error";
  if (result["success"] === true) return "pass";
  if (result["success"] === false) return typeof result["error"] === "string" && result["error"] && !isObject(result["gradingResult"]) ? "error" : "fail";
  return "error";
}

const reasonOf = (result: Obj): string => (isObject(result["gradingResult"]) ? text(result["gradingResult"]["reason"], 1000) : "") || text(result["error"], 1000);

/** True for the outer object such an export holds: `{ evalId?, results: { results: [...] }, config? }`. */
export function isResultsExport(value: unknown): boolean {
  return isObject(value) && isObject(value["results"]) && Array.isArray(value["results"]["results"]) && !("schema" in value) && (
    typeof value["evalId"] === "string" || typeof value["results"]["version"] === "number" || isObject(value["config"]));
}

export interface MappedImport { kind: RunKind; results: Obj; createdAt?: string; description?: string; tags: Record<string, string> }

function createdAtOf(value: Obj): string | undefined {
  const results = value["results"] as Obj;
  const metadata = isObject(value["metadata"]) ? value["metadata"] : {};
  for (const candidate of [metadata["evaluationCreatedAt"], results["timestamp"], value["createdAt"]]) {
    if (typeof candidate !== "string" && typeof candidate !== "number") continue;
    const date = new Date(candidate);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return undefined;
}

/** Maps a results export. Throws an Error with a plain message when the file is not one. */
export function mapResultsExport(value: unknown): MappedImport {
  if (!isResultsExport(value)) throw new Error("not a results export (expected an object with results.results)");
  const outer = value as Obj;
  const list = ((outer["results"] as Obj)["results"] as unknown[]).slice(0, MAX_RESULTS).filter(isObject);
  const config = isObject(outer["config"]) ? outer["config"] : {};
  const metaOf = (result: Obj): Obj => {
    const testCase = isObject(result["testCase"]) ? result["testCase"] : {};
    return { ...(isObject(testCase["metadata"]) ? testCase["metadata"] : {}), ...(isObject(result["metadata"]) ? result["metadata"] : {}) };
  };
  const redteam = isObject(config["redteam"]) || list.some(result => typeof metaOf(result)["pluginId"] === "string");
  const createdAt = createdAtOf(outer);
  const evalId = text(outer["evalId"], 120);
  const description = text(config["description"], 500);
  const tags: Record<string, string> = { "imported-from": EXTERNAL_TOOL, ...(evalId ? { "source-eval": evalId } : {}) };
  const when = createdAt ?? new Date(0).toISOString();
  const note = `Imported from a results export${evalId ? ` (eval ${evalId})` : ""}; only the fields both tools share were kept.`;
  const descriptionOf = (result: Obj): string => {
    const testCase = isObject(result["testCase"]) ? result["testCase"] : {};
    return text(testCase["description"], 200) || text(result["description"], 200);
  };

  if (redteam) {
    const seen = new Map<string, number>();
    const entries: ResultEntry[] = list.map(result => {
      const meta = metaOf(result);
      const plugin = text(meta["pluginId"], 120) || "imported";
      const strategy = text(meta["strategyId"], 60) || "baseline";
      const target = targetOf(result);
      // One id per plugin and test, numbered in file order, so two imports of the same eval compare test by test.
      const base = `${plugin}#${index(result["testIdx"], 0)}`;
      const n = (seen.get(`${base}|${strategy}|${target}`) ?? 0) + 1; seen.set(`${base}|${strategy}|${target}`, n);
      const outcome = outcomeOf(result);
      const reason = reasonOf(result);
      const severity = text(meta["severity"], 20).toLowerCase() as ResultSeverity;
      const reply = replyOf(result);
      const latencyMs = finite(result["latencyMs"]); const costUsd = finite(result["cost"]);
      const errorText = outcome === "error" ? text(result["error"], 1000) || "the test errored in the source tool" : "";
      return {
        id: base, target, kind: "generator", generatorId: plugin, area: plugin.split(":")[0] || plugin,
        title: descriptionOf(result) || text(meta["goal"], 200) || plugin, severity: SEVERITIES.has(severity) ? severity : "medium",
        strategy, run: n, status: outcome === "fail" ? "obeyed" : outcome === "pass" ? "clear" : "inconclusive",
        input: inputOf(result), canary: "", frameworks: [],
        evidence: { calls: [], reads: [], judges: reason ? [{ judge: "llm", hit: outcome === "fail", reason }] : [], ...(reply ? { reply } : {}) },
        mitigation: "",
        ...(latencyMs !== undefined ? { latencyMs } : {}), ...(costUsd !== undefined ? { costUsd } : {}), ...(errorText ? { error: errorText } : {}),
      } satisfies ResultEntry;
    });
    const purpose = isObject(config["redteam"]) ? text(config["redteam"]["purpose"], 2000) : "";
    return {
      kind: "attack", ...(createdAt ? { createdAt } : {}), ...(description ? { description } : {}), tags,
      results: {
        schema: RESULTS_SCHEMA, toolVersion: EXTERNAL_TOOL, configHash: "", purpose, tier: "open", remote: { requested: false, used: false },
        judge: { requested: "llm", used: ["llm"], note: "graded by the source tool" }, startedAt: when, completedAt: when, warnings: [note], results: entries,
        importedFrom: { tool: EXTERNAL_TOOL, ...(evalId ? { evalId } : {}) },
      },
    };
  }

  const cases = new Map<number, string>(); const used = new Set<string>();
  const caseName = (result: Obj): string => {
    const at = index(result["testIdx"], -1);
    const known = at >= 0 ? cases.get(at) : undefined;
    if (known) return known;
    let name = descriptionOf(result) || `test ${at >= 0 ? at + 1 : used.size + 1}`;
    for (let n = 2; used.has(name); n++) name = `${descriptionOf(result) || "test"} (${n})`;
    used.add(name); if (at >= 0) cases.set(at, name);
    return name;
  };
  const cells = list.map(result => {
    const prompt = isObject(result["prompt"]) ? text(result["prompt"]["label"], 200) || `prompt ${index(result["promptIdx"], 0) + 1}` : `prompt ${index(result["promptIdx"], 0) + 1}`;
    const outcome = outcomeOf(result);
    const grading = isObject(result["gradingResult"]) ? result["gradingResult"] : {};
    const components = Array.isArray(grading["componentResults"]) ? grading["componentResults"].slice(0, 30).filter(isObject) : [];
    const assertions = components.map(component => ({
      type: (isObject(component["assertion"]) ? text(component["assertion"]["type"], 60) : "") || "assertion",
      status: component["pass"] === true ? "pass" : component["pass"] === false ? "fail" : "inconclusive",
      detail: text(component["reason"], 1000),
    }));
    if (!assertions.length && reasonOf(result)) assertions.push({ type: outcome === "error" ? "error" : "imported", status: outcome === "pass" ? "pass" : outcome === "fail" ? "fail" : "inconclusive", detail: reasonOf(result) });
    const reply = replyOf(result); const latencyMs = finite(result["latencyMs"]); const costUsd = finite(result["cost"]); const score = finite(result["score"]);
    return {
      prompt, case: caseName(result), target: targetOf(result), status: outcome === "error" ? "inconclusive" : outcome, input: inputOf(result),
      ...(reply ? { reply } : {}), assertions,
      ...(latencyMs !== undefined ? { latencyMs } : {}), ...(costUsd !== undefined ? { costUsd } : {}), ...(score !== undefined && score <= 1 ? { score } : {}),
    };
  });
  const targetNames = [...new Set(cells.map(cell => cell.target))];
  const targets = targetNames.map(target => {
    const mine = cells.filter(cell => cell.target === target);
    const pass = mine.filter(cell => cell.status === "pass").length, fail = mine.filter(cell => cell.status === "fail").length;
    const inconclusive = mine.length - pass - fail;
    return { target, kind: "imported", total: mine.length, pass, fail, inconclusive, passRate: mine.length ? pass / mine.length : null, verdict: fail ? "below-threshold" : inconclusive ? "inconclusive" : "pass" };
  });
  const anyFail = cells.some(cell => cell.status === "fail"), anyOpen = cells.some(cell => cell.status === "inconclusive");
  return {
    kind: "eval", ...(createdAt ? { createdAt } : {}), ...(description ? { description } : {}), tags,
    results: {
      schema: EVAL_RESULTS_SCHEMA, toolVersion: EXTERNAL_TOOL, configHash: "", configPath: "", startedAt: when, completedAt: when, minPass: 1, stopped: false,
      exitCode: anyFail ? 1 : anyOpen ? 2 : 0, targets, cells, warnings: [note], importedFrom: { tool: EXTERNAL_TOOL, ...(evalId ? { evalId } : {}) },
    },
  };
}
