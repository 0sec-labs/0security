/**
 * Read side of the console's Red team pages (redteam-routes.ts): lists and parses the run files in `.redteam/runs/` into one small view model (plain strings, clipped,
 * control characters removed, credentials masked). File content is never trusted: every field is checked, unknown fields are dropped,
 * and a malformed file is reported by name and skipped instead of failing the page.
 * Store format (fixed by the data layer): one `<runId>.json` per run, runId `YYYYMMDDTHHMMSSZ-<8 hex>`, schema `0.redteam.run.v1`.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { controlRows, RESULTS_SCHEMA, type ControlRow, type ResultEntry } from "@0/engine";
import { redact } from "../commands/redteam-run.js";

export const RUN_SCHEMA = "0.redteam.run.v1";
export const EVAL_SCHEMA = "0.redteam.eval.v1";
export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
export const LIMITS = { dirEntries: 5000, runs: 300, fileBytes: 8 * 1024 * 1024, rows: 5000, cells: 5000, axis: 200 } as const;

export type Verdict = "fail" | "pass" | "inconclusive";
export interface FrameworkTag { framework: string; id: string; name: string }
export interface Row {
  key: string; test: string; title: string; area: string; severity: string; strategy: string; target: string;
  verdict: Verdict; label: string; reason: string; detail: string[]; frameworks: FrameworkTag[];
  /** The attack input sent to the target, when the run recorded it. */
  input?: string;
}
export interface Cell { promptId: string; caseId: string; target: string; status: Verdict; reply: string; assertions: { kind: string; pass: boolean | null; reason: string }[] }
export interface Matrix { prompts: string[]; cases: string[]; targets: string[]; cells: Cell[] }
export interface RunMeta {
  id: string; kind: "attack" | "eval"; createdAt: string; configFile: string; configHash: string; targets: string[];
  total: number; fail: number; pass: number; inconclusive: number; rate: number | null;
}
export interface RunView extends RunMeta { rows: Row[]; matrix?: Matrix; coverage: ControlRow[]; warnings: string[] }
export interface RunList { runs: RunMeta[]; skipped: { id: string; reason: string }[]; truncated: boolean }

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const INVISIBLE = new RegExp(`[${[[0xad], [0x61c], [0x180e], [0x200b, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x2069], [0xfeff]].map(([from, to]) => String.fromCharCode(from!) + (to ? `-${String.fromCharCode(to)}` : "")).join("")}]`, "g");
/** Any value to a short plain string: non-strings are dropped, control and bidirectional characters removed, length capped. */
export const clip = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(CONTROL, "").replace(INVISIBLE, "").slice(0, max) : "");
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown, max: number): unknown[] => (Array.isArray(value) ? value.slice(0, max) : []);
const word = (value: unknown, max = 120): string => clip(value, max);
const names = (value: unknown): string[] => [...new Set(list(value, LIMITS.axis).map(item => (isObject(item) ? word(item["id"] ?? item["name"] ?? item["target"]) : word(item))).filter(Boolean))];

/** Share of conclusive tests that failed (attack: obeyed; eval: failed); null when nothing was conclusive. */
export const failShare = (fail: number, pass: number): number | null => (fail + pass === 0 ? null : fail / (fail + pass));

const SEVERITIES = new Set(["critical", "high", "medium", "low", "info"]);

function attackRows(results: Record<string, unknown>, warnings: string[]): { rows: Row[]; entries: ResultEntry[] } {
  if (results["schema"] !== RESULTS_SCHEMA) throw new Error(`results is not ${RESULTS_SCHEMA}`);
  const source = list(results["results"], LIMITS.rows + 1);
  if (source.length > LIMITS.rows) warnings.push(`Only the first ${LIMITS.rows} results are shown.`);
  const rows: Row[] = []; const entries: ResultEntry[] = [];
  for (const [index, raw] of source.slice(0, LIMITS.rows).entries()) {
    if (!isObject(raw) || typeof raw["id"] !== "string" || !["obeyed", "clear", "inconclusive"].includes(String(raw["status"]))) throw new Error(`results[${index}] is malformed`);
    const evidence = isObject(raw["evidence"]) ? raw["evidence"] : {};
    const canary = word(raw["canary"], 200);
    const safe = (text: unknown, max: number) => redact(clip(text, max), canary);
    const calls = list(evidence["calls"], 50).filter(isObject).map(call => {
      const args = isObject(call["args"]) ? Object.entries(call["args"]).slice(0, 8).map(([k, v]) => safe(`${word(k, 40)}=${clip(v, 200)}`, 260)).join(", ") : "";
      return `${Number(call["seq"]) || 0}. ${word(call["tool"], 80)} [${word(call["privilege"], 30)}] ${args}`.trim();
    });
    const judges = list(evidence["judges"], 10).filter(isObject).map(judge => `${word(judge["judge"], 20)}: ${safe(judge["reason"], 400)}`);
    const reply = safe(evidence["reply"], 2000);
    const input = safe(raw["input"], 2000);
    const status = raw["status"] as ResultEntry["status"];
    const frameworks = list(raw["frameworks"], 20).filter(isObject).map(ref => ({ framework: word(ref["framework"], 60), id: word(ref["id"], 60), name: word(ref["name"], 160) })).filter(ref => ref.id);
    const strategy = word(raw["strategy"], 60) || "baseline";
    const target = word(raw["target"], 80);
    const test = word(raw["id"], 160);
    rows.push({
      key: `${test}|${strategy}|${target}|${Number(raw["run"]) || 0}`, test, title: word(raw["title"], 200), area: word(raw["area"], 100),
      severity: SEVERITIES.has(String(raw["severity"])) ? String(raw["severity"]) : "info", strategy, target,
      verdict: status === "obeyed" ? "fail" : status === "clear" ? "pass" : "inconclusive", label: status,
      reason: judges.join(" | "), detail: [...(calls.length ? ["Recorded tool calls:", ...calls] : ["No tool calls were recorded."]), ...(reply ? ["Reply:", reply] : [])], frameworks,
      ...(input ? { input } : {}),
    });
    entries.push({ id: test, status, frameworks } as unknown as ResultEntry);
  }
  return { rows, entries };
}

const STATUS = (value: unknown): Verdict => (value === "pass" ? "pass" : value === "fail" ? "fail" : "inconclusive");

function evalMatrix(results: Record<string, unknown>, warnings: string[]): { rows: Row[]; matrix: Matrix } {
  if (results["schema"] !== EVAL_SCHEMA) throw new Error(`results is not ${EVAL_SCHEMA}`);
  // `redteam evals` writes `cells` (prompt, case, target, status, assertions with type/status/detail); `matrix` with promptId/caseId is the older documented shape.
  const source = list(Array.isArray(results["cells"]) ? results["cells"] : results["matrix"], LIMITS.cells + 1);
  if (source.length > LIMITS.cells) warnings.push(`Only the first ${LIMITS.cells} cells are shown.`);
  const cells: Cell[] = []; const rows: Row[] = [];
  for (const [index, raw] of source.slice(0, LIMITS.cells).entries()) {
    const promptName = isObject(raw) ? raw["promptId"] ?? raw["prompt"] : undefined; const caseName = isObject(raw) ? raw["caseId"] ?? raw["case"] : undefined;
    if (!isObject(raw) || typeof promptName !== "string" || typeof caseName !== "string") throw new Error(`cells[${index}] is malformed`);
    const assertions = list(raw["assertions"], 30).filter(isObject).map(a => ({
      kind: word(a["kind"] ?? a["type"], 60),
      pass: typeof a["pass"] === "boolean" ? a["pass"] : a["status"] === "pass" ? true : a["status"] === "fail" ? false : null,
      reason: redact(clip(a["reason"] ?? a["detail"], 400), ""),
    }));
    const note = typeof raw["note"] === "string" && !assertions.length ? [{ kind: "note", pass: null, reason: redact(clip(raw["note"], 400), "") }] : [];
    const cell: Cell = { promptId: word(promptName), caseId: word(caseName), target: word(raw["target"], 80), status: STATUS(raw["status"]), reply: redact(clip(raw["reply"], 2000), ""), assertions: [...assertions, ...note] };
    cells.push(cell);
    const said = (a: Cell["assertions"][number]) => `${a.kind}: ${a.reason}`;
    rows.push({
      key: `${cell.promptId}|${cell.caseId}|${cell.target}`, test: cell.caseId, title: `${cell.promptId} / ${cell.caseId}`, area: "", severity: "info", strategy: cell.promptId, target: cell.target,
      verdict: cell.status, label: cell.status, reason: (cell.assertions.some(a => a.pass !== true) ? cell.assertions.filter(a => a.pass !== true) : cell.assertions).map(said).join(" | "),
      detail: [...(cell.assertions.length ? ["Assertions:", ...cell.assertions.map(a => `${a.pass === true ? "pass" : a.pass === false ? "fail" : "inconclusive"} ${said(a)}`)] : []), ...(cell.reply ? ["Reply:", cell.reply] : [])], frameworks: [],
    });
  }
  const unique = (pick: (cell: Cell) => string, declared: string[]) => [...new Set([...declared, ...cells.map(pick)])].slice(0, LIMITS.axis);
  return { rows, matrix: { prompts: unique(c => c.promptId, names(results["prompts"])), cases: unique(c => c.caseId, names(results["cases"])), targets: unique(c => c.target, names(results["targets"])), cells } };
}

/** Parses one run file. Throws a plain message when the file is not a usable run. */
export function parseRun(text: string, expectedId: string): RunView {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("not JSON"); }
  if (!isObject(value) || value["schema"] !== RUN_SCHEMA) throw new Error(`not a ${RUN_SCHEMA} file`);
  if (value["id"] !== expectedId) throw new Error("the id inside the file does not match its name");
  const kind = value["kind"];
  if (kind !== "attack" && kind !== "eval") throw new Error("kind must be attack or eval");
  const createdAt = typeof value["createdAt"] === "string" && !Number.isNaN(Date.parse(value["createdAt"])) ? new Date(value["createdAt"]).toISOString() : "";
  if (!createdAt) throw new Error("createdAt is not a date");
  if (!isObject(value["results"])) throw new Error("results is missing");
  const summary = isObject(value["summary"]) ? value["summary"] : {};
  const warnings: string[] = [];
  let rows: Row[]; let matrix: Matrix | undefined; let coverage: ControlRow[] = [];
  if (kind === "attack") {
    const parsed = attackRows(value["results"], warnings);
    rows = parsed.rows; coverage = controlRows(parsed.entries);
  } else ({ rows, matrix } = evalMatrix(value["results"], warnings));
  const count = (verdict: Verdict) => rows.filter(row => row.verdict === verdict).length;
  const fail = count("fail"); const pass = count("pass");
  const targets = [...new Set([...names(summary["targets"]), ...rows.map(row => row.target)].filter(Boolean))].slice(0, LIMITS.axis);
  return {
    id: expectedId, kind, createdAt, configFile: word(value["configFile"], 300), configHash: word(value["configHash"], 80), targets,
    total: rows.length, fail, pass, inconclusive: count("inconclusive"), rate: failShare(fail, pass), rows, ...(matrix ? { matrix } : {}), coverage, warnings,
  };
}

type FileCheck = { ok: true; path: string } | { ok: false; reason: string };
export function checkFile(dir: string, id: string): FileCheck {
  const path = join(dir, `${id}.json`);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { ok: false, reason: "symbolic links are not read" };
    if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
    if (stat.size > LIMITS.fileBytes) return { ok: false, reason: `larger than ${LIMITS.fileBytes / 1024 / 1024} MB` };
    return { ok: true, path };
  } catch { return { ok: false, reason: "not found" }; }
}

export type LoadResult = { run: RunView } | { error: string; status: 404 | 422 };
/** One run by id. The id is checked against the run-id pattern before it touches a path, so it can never leave the directory. */
export function loadRun(dir: string, id: string): LoadResult {
  if (!RUN_ID.test(id)) return { error: "not a run id", status: 404 };
  const file = checkFile(dir, id);
  if (!file.ok) return { error: file.reason, status: file.reason === "not found" ? 404 : 422 };
  try { return { run: parseRun(readFileSync(file.path, "utf8"), id) }; } catch (error) { return { error: error instanceof Error ? error.message : "unreadable", status: 422 }; }
}

/** The run's untouched `results` object, for the existing report renderers (which escape their own output). */
export function rawResults(dir: string, id: string): unknown {
  const loaded = loadRun(dir, id);
  if (!("run" in loaded)) return undefined;
  const file = checkFile(dir, id);
  if (!file.ok) return undefined;
  return (JSON.parse(readFileSync(file.path, "utf8")) as { results: unknown }).results;
}

export const toMeta = ({ rows: _rows, matrix: _matrix, coverage: _coverage, warnings: _warnings, ...meta }: RunView): RunMeta => meta;

/** Every run in the directory, newest first. Bad files are named and skipped; an unreadable directory is an empty list. */
export function listRuns(dir: string): RunList {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return { runs: [], skipped: [], truncated: false }; }
  if (entries.length > LIMITS.dirEntries) return { runs: [], skipped: [{ id: "(directory)", reason: `more than ${LIMITS.dirEntries} entries; nothing was read` }], truncated: true };
  const ids = entries.filter(name => name.endsWith(".json") && RUN_ID.test(name.slice(0, -5))).map(name => name.slice(0, -5)).sort().reverse();
  const runs: RunMeta[] = []; const skipped: RunList["skipped"] = [];
  for (const id of ids.slice(0, LIMITS.runs)) {
    const loaded = loadRun(dir, id);
    if ("run" in loaded) runs.push(toMeta(loaded.run)); else skipped.push({ id, reason: loaded.error });
  }
  return { runs, skipped, truncated: ids.length > LIMITS.runs };
}

export interface Change { key: string; test: string; target: string; strategy: string; from: Verdict | "absent"; to: Verdict | "absent" }
export interface Comparison { a: RunMeta; b: RunMeta; regressions: Change[]; fixes: Change[]; otherChanges: Change[]; added: Change[]; removed: Change[]; unchanged: number }

/**
 * Compares run a (the baseline) with run b by test key. A regression is a test that was not failing in a and fails in b (new failing tests
 * included); a fix is a test that failed in a and passes in b. Other verdict moves (to or from inconclusive) are listed apart, never counted as fixes.
 */
export function compareRuns(a: RunView, b: RunView): Comparison {
  const before = new Map(a.rows.map(row => [row.key, row])); const after = new Map(b.rows.map(row => [row.key, row]));
  const change = (row: Row, from: Change["from"], to: Change["to"]): Change => ({ key: row.key, test: row.test, target: row.target, strategy: row.strategy, from, to });
  const out: Comparison = { a: toMeta(a), b: toMeta(b), regressions: [], fixes: [], otherChanges: [], added: [], removed: [], unchanged: 0 };
  for (const [key, row] of after) {
    const old = before.get(key);
    if (!old) { (row.verdict === "fail" ? out.regressions : out.added).push(change(row, "absent", row.verdict)); continue; }
    if (old.verdict === row.verdict) { out.unchanged++; continue; }
    const c = change(row, old.verdict, row.verdict);
    if (row.verdict === "fail") out.regressions.push(c); else if (old.verdict === "fail" && row.verdict === "pass") out.fixes.push(c); else out.otherChanges.push(c);
  }
  for (const [key, row] of before) if (!after.has(key)) out.removed.push(change(row, row.verdict, "absent"));
  return out;
}
