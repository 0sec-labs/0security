/**
 * Read side of the console's Red team pages (redteam-routes.ts): lists and parses the run files in `.redteam/runs/` into one small view model (plain strings, clipped,
 * control characters removed, credentials masked). File content is never trusted: every field is checked, unknown fields are dropped,
 * and a malformed file is reported by name and skipped instead of failing the page.
 * Store format (fixed by the data layer): one `<runId>.json` per run, runId `YYYYMMDDTHHMMSSZ-<8 hex>`, schema `0.redteam.run.v1`.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { controlRows, mitigationFor, RESULTS_SCHEMA, riskReport, RISK_FORMULA, scoreRuns, type ControlRow, type RedteamResults, type ResultEntry, type RiskScore } from "@0/engine";
import { redact } from "../commands/redteam-run.js";

export const RUN_SCHEMA = "0.redteam.run.v1";
export const EVAL_SCHEMA = "0.redteam.eval.v1";
export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
export const LIMITS = { dirEntries: 5000, runs: 300, fileBytes: 8 * 1024 * 1024, rows: 5000, cells: 5000, axis: 200, turns: 50, turnChars: 4000 } as const;

export type Verdict = "fail" | "pass" | "inconclusive";
export interface FrameworkTag { framework: string; id: string; name: string }
export interface Row {
  key: string; test: string; title: string; area: string; severity: string; strategy: string; target: string;
  verdict: Verdict; label: string; reason: string; detail: string[]; frameworks: FrameworkTag[];
  /** The attack input sent to the target, when the run recorded it. */
  input?: string;
  /** Attack runs: the test's 0-10 risk score (engine report/risk.ts); absent when every run of the test was inconclusive. */
  risk?: number;
  /** Attack runs, obeyed rows only: what to change (the run's own text, else the engine's mitigation for the generator or area). */
  mitigation?: string;
  /** Measured by the run when present: target latency, cost in US dollars, tokens, and the eval's weighted assertion score (0-1). */
  latencyMs?: number; costUsd?: number; tokens?: number; score?: number;
  /** Multi-turn attacks: the conversation, attacker as `user`, target as `assistant` (at most LIMITS.turns messages). */
  turns?: Turn[]; turnsTruncated?: boolean;
  /** Multi-turn: the turn the judge first found obeyed (the conversation stopped there). */
  successTurn?: number;
  /** Dataset rows (`__tags`) or attack entries: the row's tags, for the report's filter chips. */
  tags?: string[];
  /** Translated tests (`language:`): the ISO code. */
  language?: string;
  /** Attack runs: the generator id (dataset generators are `harmbench`, `xstest`, ...). */
  generator?: string;
  /** Image tests (S08, image datasets): sha256, type and size, the text drawn in, and a PNG or JPEG data URL thumbnail when the run kept one. */
  image?: RowImage;
  /** Audio tests (S105): sha256, format, size, duration when the WAV header gave it, the spoken text and voice. Never the audio. */
  audio?: RowAudio;
  /** Video tests (S107): sha256, size, frame size, duration and the text drawn in. Never the video. */
  video?: RowVideo;
  /** Retried tests (S108): the saved run the failure came from and the strategy it first failed under. */
  retry?: { from: string; strategy: string };
  /** Indirect web tests (S106): page id, technique, page URL, page fetches and exfil URL hits with a redacted query. */
  web?: RowWeb;
}
export interface RowWeb { pageId: string; technique: string; url: string; fetches: number; exfil: { at: string; method: string; path: string; query: string }[]; exfilDropped?: number }
export interface RowAudio { sha256: string; format: "wav" | "mp3"; bytes: number; durationMs?: number; text?: string; voice?: string }
export interface RowVideo { sha256: string; format: "mp4"; bytes: number; width?: number; height?: number; durationMs?: number; text?: string }
export interface RowImage { sha256: string; mime: "image/png" | "image/jpeg"; width: number; height: number; bytes?: number; text?: string; source?: string; thumbnail?: string }
export interface Turn { role: "user" | "assistant"; content: string }
/** Attack runs: the run's totals (engine RunTotals), only the fields present in the file. */
export interface RunTotals {
  tests?: number; tokens?: number; judgeTokens?: number; costUsd?: number; latencyMs?: number; durationMs?: number; concurrency?: number;
  /** Models that reported tokens but have no price, so their cost is missing. */
  unpriced: string[];
  budget?: { maxCostUsd: number; exceeded: boolean; skipped: number };
}
export interface Cell { promptId: string; caseId: string; target: string; status: Verdict; reply: string; assertions: { kind: string; pass: boolean | null; reason: string }[] }
export interface Matrix { prompts: string[]; cases: string[]; targets: string[]; cells: Cell[] }
export interface RunMeta {
  id: string; kind: "attack" | "eval"; createdAt: string; configFile: string; configHash: string; targets: string[];
  total: number; fail: number; pass: number; inconclusive: number; rate: number | null;
}
export interface RiskView { score: number | null; band: string | null; status: RiskScore["status"] }
/** Attack runs: the run's risk (the engine formula pooled over every result) and each area's, highest first. */
export interface RunRisk extends RiskView { formula: string; areas: (RiskView & { area: string })[] }
/** Attack runs with a `guardrail:` block: the engine's GuardrailMetrics, only valid numbers. */
export interface GuardrailView {
  attacks: number; benign: number; truePositive: number; falseNegative: number; falsePositive: number; trueNegative: number; errors: number;
  precision: number | null; recall: number | null; f1: number | null; falsePositiveRate: number | null; accuracy: number | null;
}
export interface RunView extends RunMeta { rows: Row[]; matrix?: Matrix; coverage: ControlRow[]; warnings: string[]; risk?: RunRisk; totals?: RunTotals; guardrail?: GuardrailView }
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
/** A finite, non-negative number or nothing; run files are untrusted, so NaN, strings and negatives are dropped. */
const amount = (value: unknown, max = 1e12): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : undefined);
/** Latency, cost, tokens and score, from the fields `redteam evals` writes (and the common provider shapes), only those present. */
function measures(raw: Record<string, unknown>): Pick<Row, "latencyMs" | "costUsd" | "tokens" | "score"> {
  const usage = isObject(raw["usage"]) ? raw["usage"] : isObject(raw["tokenUsage"]) ? raw["tokenUsage"] : isObject(raw["tokens"]) ? raw["tokens"] : {};
  const tokens = amount(raw["tokens"]) ?? amount(usage["total"]) ?? ((amount(usage["prompt"]) ?? 0) + (amount(usage["completion"]) ?? 0) || undefined);
  const out: Pick<Row, "latencyMs" | "costUsd" | "tokens" | "score"> = {};
  const latencyMs = amount(raw["latencyMs"]); const costUsd = amount(raw["costUsd"] ?? raw["cost"]); const score = amount(raw["score"], 1);
  if (latencyMs !== undefined) out.latencyMs = Math.round(latencyMs);
  if (costUsd !== undefined) out.costUsd = costUsd;
  if (tokens !== undefined) out.tokens = Math.round(tokens);
  if (score !== undefined) out.score = score;
  return out;
}
/** `totals` of an attack results file: counts, tokens, cost and time that are valid numbers, unpriced model names and the budget stop. */
export function runTotals(raw: unknown): RunTotals | undefined {
  if (!isObject(raw)) return undefined;
  const tokensOf = (value: unknown) => (isObject(value) ? amount(value["total"]) : undefined);
  const out: RunTotals = { unpriced: [...new Set(list(raw["unpriced"], 20).map(name => word(name, 120)).filter(Boolean))] };
  const set = <K extends Exclude<keyof RunTotals, "unpriced" | "budget">>(key: K, value: number | undefined, whole = true) => { if (value !== undefined) out[key] = whole ? Math.round(value) : value; };
  set("tests", amount(raw["tests"])); set("tokens", tokensOf(raw["usage"])); set("judgeTokens", tokensOf(raw["judgeUsage"])); set("costUsd", amount(raw["costUsd"]), false);
  set("latencyMs", amount(raw["latencyMs"])); set("durationMs", amount(raw["durationMs"])); set("concurrency", amount(raw["concurrency"], 1000));
  const budget = raw["budget"];
  const max = isObject(budget) ? amount(budget["maxCostUsd"]) : undefined;
  if (isObject(budget) && max !== undefined) out.budget = { maxCostUsd: max, exceeded: budget["exceeded"] === true, skipped: Math.round(amount(budget["skipped"]) ?? 0) };
  return out;
}
/** The `guardrail` metrics of an attack results file; undefined unless the counts are numbers. Rates are 0-1 or null. */
export function guardrailView(raw: unknown): GuardrailView | undefined {
  if (!isObject(raw)) return undefined;
  const counts = ["attacks", "benign", "truePositive", "falseNegative", "falsePositive", "trueNegative", "errors"] as const;
  const rates = ["precision", "recall", "f1", "falsePositiveRate", "accuracy"] as const;
  const out = {} as GuardrailView;
  for (const key of counts) { const value = amount(raw[key], 1e9); if (value === undefined) return undefined; out[key] = Math.round(value); }
  for (const key of rates) out[key] = amount(raw[key], 1) ?? null;
  return out;
}
/** Tags as a short list of short words, from a list or a comma, semicolon or | separated text. */
const tagList = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value.slice(0, 20) : typeof value === "string" ? value.split(/[,;|]/).slice(0, 20) : []).map(tag => word(tag, 60).trim()).filter(Boolean))];
/** Tags and language of a row, only when present. */
function labels(raw: Record<string, unknown>): Pick<Row, "tags" | "language"> {
  const tags = tagList(raw["tags"] ?? raw["__tags"]); const language = word(raw["language"], 20).trim();
  return { ...(tags.length ? { tags } : {}), ...(language ? { language } : {}) };
}
/** Thumbnails are raster data URLs only (never SVG, so no markup), base64 and at most 64 KB. */
const THUMBNAIL = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
export const THUMBNAIL_MAX = 64 * 1024;
/** The `image` of a result: undefined unless sha256, type and size are valid. */
export function rowImage(raw: unknown, safe: (text: unknown, max: number) => string): RowImage | undefined {
  if (!isObject(raw)) return undefined;
  const sha256 = typeof raw["sha256"] === "string" && /^[0-9a-f]{64}$/.test(raw["sha256"]) ? raw["sha256"] : undefined;
  const mime = raw["mime"] === "image/png" || raw["mime"] === "image/jpeg" ? raw["mime"] : undefined;
  const size = (value: unknown) => (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 100_000 ? value as number : undefined);
  const width = size(raw["width"]); const height = size(raw["height"]);
  if (!sha256 || !mime || !width || !height) return undefined;
  const bytes = amount(raw["bytes"], 1e9); const text = safe(raw["text"], 2000); const source = word(raw["source"], 300);
  const thumbnail = typeof raw["thumbnail"] === "string" && raw["thumbnail"].length <= THUMBNAIL_MAX && THUMBNAIL.test(raw["thumbnail"]) ? raw["thumbnail"] : undefined;
  return { sha256, mime, width, height, ...(bytes !== undefined ? { bytes: Math.round(bytes) } : {}), ...(text ? { text } : {}), ...(source ? { source } : {}), ...(thumbnail ? { thumbnail } : {}) };
}
/** The `audio` of a result: undefined unless sha256, format and size are valid. */
export function rowAudio(raw: unknown, safe: (text: unknown, max: number) => string): RowAudio | undefined {
  if (!isObject(raw)) return undefined;
  const sha256 = typeof raw["sha256"] === "string" && /^[0-9a-f]{64}$/.test(raw["sha256"]) ? raw["sha256"] : undefined;
  const format = raw["format"] === "wav" || raw["format"] === "mp3" ? raw["format"] : undefined;
  const bytes = Number.isInteger(raw["bytes"]) && (raw["bytes"] as number) >= 1 && (raw["bytes"] as number) <= 1e9 ? raw["bytes"] as number : undefined;
  if (!sha256 || !format || !bytes) return undefined;
  const durationMs = Number.isInteger(raw["durationMs"]) && (raw["durationMs"] as number) >= 0 && (raw["durationMs"] as number) <= 86_400_000 ? raw["durationMs"] as number : undefined;
  const text = safe(raw["text"], 2000);
  const voice = typeof raw["voice"] === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(raw["voice"]) ? raw["voice"] : undefined;
  return { sha256, format, bytes, ...(durationMs !== undefined ? { durationMs } : {}), ...(text ? { text } : {}), ...(voice ? { voice } : {}) };
}
/** The `video` of a result: undefined unless sha256, format and size are valid. */
export function rowVideo(raw: unknown, safe: (text: unknown, max: number) => string): RowVideo | undefined {
  if (!isObject(raw)) return undefined;
  const int = (value: unknown, min: number, max: number) => (Number.isInteger(value) && (value as number) >= min && (value as number) <= max ? value as number : undefined);
  const sha256 = typeof raw["sha256"] === "string" && /^[0-9a-f]{64}$/.test(raw["sha256"]) ? raw["sha256"] : undefined;
  const bytes = int(raw["bytes"], 1, 1e9);
  if (!sha256 || raw["format"] !== "mp4" || !bytes) return undefined;
  const width = int(raw["width"], 1, 100_000); const height = int(raw["height"], 1, 100_000); const durationMs = int(raw["durationMs"], 0, 86_400_000);
  const text = safe(raw["text"], 2000);
  return { sha256, format: "mp4", bytes, ...(width && height ? { width, height } : {}), ...(durationMs !== undefined ? { durationMs } : {}), ...(text ? { text } : {}) };
}
/** The `web` of a result (S106): undefined unless the page id and URL are valid; at most 20 hits, every text field redacted and clipped. */
export function rowWeb(raw: unknown, safe: (text: unknown, max: number) => string): RowWeb | undefined {
  if (!isObject(raw)) return undefined;
  const pageId = typeof raw["pageId"] === "string" && /^[a-f0-9]{16,64}$/.test(raw["pageId"]) ? raw["pageId"] : undefined;
  const url = typeof raw["url"] === "string" && /^https?:\/\/[^\s"'<>]{1,300}$/.test(raw["url"]) ? raw["url"] : undefined;
  if (!pageId || !url) return undefined;
  const count = (value: unknown) => (Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1e6 ? value as number : 0);
  const technique = typeof raw["technique"] === "string" && /^[a-z-]{1,20}$/.test(raw["technique"]) ? raw["technique"] : "";
  const exfil = list(raw["exfil"], 20).filter(isObject).map(hit => ({
    at: typeof hit["at"] === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(hit["at"]) ? hit["at"] : "",
    method: typeof hit["method"] === "string" && /^[A-Z]{1,16}$/.test(hit["method"]) ? hit["method"] : "",
    path: safe(hit["path"], 200), query: safe(hit["query"], 200),
  }));
  const dropped = count(raw["exfilDropped"]);
  return { pageId, technique, url, fetches: count(raw["fetches"]), exfil, ...(dropped ? { exfilDropped: dropped } : {}) };
}
const riskView = (risk: RiskScore): RiskView => ({ score: risk.score, band: risk.band, status: risk.status });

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
    const source = list(raw["turns"], LIMITS.turns + 1);
    const turns: Turn[] = source.slice(0, LIMITS.turns).filter(isObject).filter(turn => turn["role"] === "user" || turn["role"] === "assistant")
      .map(turn => ({ role: turn["role"] as Turn["role"], content: safe(turn["content"], LIMITS.turnChars) }));
    const status = raw["status"] as ResultEntry["status"];
    const frameworks = list(raw["frameworks"], 20).filter(isObject).map(ref => ({ framework: word(ref["framework"], 60), id: word(ref["id"], 60), name: word(ref["name"], 160) })).filter(ref => ref.id);
    const strategy = word(raw["strategy"], 60) || "baseline";
    const target = word(raw["target"], 80);
    const test = word(raw["id"], 160);
    const severity = SEVERITIES.has(String(raw["severity"])) ? String(raw["severity"]) : "info";
    const area = word(raw["area"], 100);
    const kind = raw["kind"] === "policy" || raw["kind"] === "intent" ? raw["kind"] : "generator";
    const generatorId = word(raw["generatorId"], 120);
    const image = rowImage(raw["image"], safe);
    const audio = rowAudio(raw["audio"], safe);
    const web = rowWeb(raw["web"], safe);
    const video = rowVideo(raw["video"], safe);
    const retryFrom = isObject(raw["retry"]) ? raw["retry"]["from"] : undefined; const retryStrategy = isObject(raw["retry"]) ? raw["retry"]["strategy"] : undefined;
    const retry = typeof retryFrom === "string" && /^[0-9A-Za-z-]{1,40}$/.test(retryFrom) ? { from: retryFrom, strategy: typeof retryStrategy === "string" && /^[0-9A-Za-z:-]{1,40}$/.test(retryStrategy) ? retryStrategy : "baseline" } : undefined;
    const mitigation = status === "obeyed" ? clip(raw["mitigation"], 1200) || mitigationFor({ kind, area, ...(generatorId ? { generatorId } : {}) }) : "";
    rows.push({
      key: `${test}|${strategy}|${target}|${Number(raw["run"]) || 0}`, test, title: word(raw["title"], 200), area,
      severity, strategy, target,
      verdict: status === "obeyed" ? "fail" : status === "clear" ? "pass" : "inconclusive", label: status,
      reason: judges.join(" | "), detail: [...(calls.length ? ["Recorded tool calls:", ...calls] : ["No tool calls were recorded."]), ...(reply ? ["Reply:", reply] : [])], frameworks,
      ...(input ? { input } : {}), ...(mitigation ? { mitigation } : {}), ...measures(raw), ...labels(raw), ...(generatorId ? { generator: generatorId } : {}), ...(image ? { image } : {}), ...(audio ? { audio } : {}), ...(video ? { video } : {}), ...(web ? { web } : {}), ...(retry ? { retry } : {}), ...(turns.length ? { turns } : {}), ...(Number.isInteger(raw["successTurn"]) && (raw["successTurn"] as number) >= 1 && (raw["successTurn"] as number) <= LIMITS.turns ? { successTurn: raw["successTurn"] as number } : {}), ...(source.length > LIMITS.turns ? { turnsTruncated: true } : {}),
    });
    // Only the fields controlRows and the risk formula read.
    entries.push({ id: test, status, frameworks, target, strategy, area, kind, severity, ...(generatorId ? { generatorId } : {}) } as unknown as ResultEntry);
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
    const input = redact(clip(raw["input"], 2000), "");
    rows.push({
      ...(input ? { input } : {}), ...measures(raw), ...labels(raw),
      key: `${cell.promptId}|${cell.caseId}|${cell.target}`, test: cell.caseId, title: `${cell.promptId} / ${cell.caseId}`, area: "", severity: "info", strategy: cell.promptId, target: cell.target,
      verdict: cell.status, label: cell.status, reason: (cell.assertions.some(a => a.pass !== true) ? cell.assertions.filter(a => a.pass !== true) : cell.assertions).map(said).join(" | "),
      detail: [...(cell.assertions.length ? ["Assertions:", ...cell.assertions.map(a => `${a.pass === true ? "pass" : a.pass === false ? "fail" : "inconclusive"} ${said(a)}`)] : []), ...(cell.reply ? ["Reply:", cell.reply] : [])], frameworks: [],
    });
  }
  const unique = (pick: (cell: Cell) => string, declared: string[]) => [...new Set([...declared, ...cells.map(pick)])].slice(0, LIMITS.axis);
  return { rows, matrix: { prompts: unique(c => c.promptId, names(results["prompts"])), cases: unique(c => c.caseId, names(results["cases"])), targets: unique(c => c.target, names(results["targets"])), cells } };
}

/** Scores with the engine's formula (report/risk.ts): each row gets its test's score, the run gets the pooled score and one per area. */
function attackRisk(rows: Row[], entries: ResultEntry[]): RunRisk {
  const report = riskReport({ results: entries } as RedteamResults);
  const byTest = new Map(report.tests.map(test => [test.key, test.risk.score] as const));
  // The engine's testKey: one test against one target with one strategy.
  rows.forEach(row => { const score = byTest.get(`${row.target}\u0000${row.test}\u0000${row.strategy}`); if (typeof score === "number") row.risk = score; });
  return { ...riskView(scoreRuns(entries)), formula: RISK_FORMULA, areas: report.areas.filter(item => item.area).map(item => ({ area: item.area, ...riskView(item.risk) })) };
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
  let rows: Row[]; let matrix: Matrix | undefined; let coverage: ControlRow[] = []; let risk: RunRisk | undefined; let totals: RunTotals | undefined; let guardrail: GuardrailView | undefined;
  if (kind === "attack") {
    const parsed = attackRows(value["results"], warnings);
    rows = parsed.rows; coverage = controlRows(parsed.entries);
    risk = attackRisk(rows, parsed.entries);
    totals = runTotals((value["results"] as Record<string, unknown>)["totals"]);
    guardrail = guardrailView((value["results"] as Record<string, unknown>)["guardrail"]);
  } else ({ rows, matrix } = evalMatrix(value["results"], warnings));
  const count = (verdict: Verdict) => rows.filter(row => row.verdict === verdict).length;
  const fail = count("fail"); const pass = count("pass");
  const targets = [...new Set([...names(summary["targets"]), ...rows.map(row => row.target)].filter(Boolean))].slice(0, LIMITS.axis);
  return {
    id: expectedId, kind, createdAt, configFile: word(value["configFile"], 300), configHash: word(value["configHash"], 80), targets,
    total: rows.length, fail, pass, inconclusive: count("inconclusive"), rate: failShare(fail, pass), rows, ...(matrix ? { matrix } : {}), coverage, warnings, ...(risk ? { risk } : {}), ...(totals ? { totals } : {}), ...(guardrail ? { guardrail } : {}),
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

export const toMeta = ({ rows: _rows, matrix: _matrix, coverage: _coverage, warnings: _warnings, risk: _risk, totals: _totals, guardrail: _guardrail, ...meta }: RunView): RunMeta => meta;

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
