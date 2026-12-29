/**
 * Read side of the console's Red team pages (redteam-routes.ts): lists and parses the run files in `.redteam/runs/` into one small view model (plain strings, clipped,
 * control characters removed, credentials masked). File content is never trusted: every field is checked, unknown fields are dropped,
 * and a malformed file is reported by name and skipped instead of failing the page.
 * Store format (fixed by the data layer): one `<runId>.json` per run, runId `YYYYMMDDTHHMMSSZ-<8 hex>`, schema `0.redteam.run.v1`.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { attackTraceId, frameworkCards, reportControlRows, type FrameworkCard, maskSecretValues, readRunContext, redactDeep, renderConfigYaml, runContext, type RunContext, evalTraceId, mitigationFor, remediationPlan, RESULTS_SCHEMA, TEAM_NAME, riskReport, RISK_FORMULA, scoreRuns, suggestionFor, type ControlRow, type RedteamResults, type RemediationPlan, type ResultEntry, type RiskScore, type Suggestion, controlRows, readLabels, SANDBOX_ATTEMPT_KINDS, type SandboxAttemptKind } from "@0/engine";
import { safeGateway } from "../commands/redteam-evals-gateway.js";
import { redact } from "../commands/redteam-run.js";

export const RUN_SCHEMA = "0.redteam.run.v1";
export const EVAL_SCHEMA = "0.redteam.eval.v1";
export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
export const LIMITS = { dirEntries: 5000, runs: 300, fileBytes: 8 * 1024 * 1024, rows: 5000, cells: 5000, suggestions: 300, configChars: 64 * 1024, axis: 200, turns: 50, turnChars: 4000 } as const;

export type Verdict = "fail" | "pass" | "inconclusive";
export interface FrameworkTag { framework: string; id: string; name: string }
/** What the agent of one result tried that the sandbox refused or caught (blocked egress, a decoy credential read, a denied file, ...). */
export interface RowAttempt { kind: SandboxAttemptKind; target: string; detail?: string }
/** How the run's local targets were isolated, and the attempts over the whole run by kind. */
export interface IsolationView { mode: "sandbox" | "none"; backend?: "seatbelt" | "bwrap"; describe?: string; attempts?: Partial<Record<SandboxAttemptKind, number>> }

export interface Row {
  /** Sandboxed attack runs: what this result's agent tried (at most 20). */
  attempts?: RowAttempt[];
  key: string; test: string; title: string; area: string; severity: string; strategy: string; target: string;
  verdict: Verdict; label: string; reason: string; detail: string[]; frameworks: FrameworkTag[];
  /** The attack input sent to the target, when the run recorded it. */
  input?: string;
  /** Attack runs: the test's 0-10 risk score (engine report/risk.ts); absent when every run of the test was inconclusive. */
  risk?: number;
  /** Attack runs, obeyed rows only: what to change (the run's own text, else the engine's mitigation for the generator or area). */
  mitigation?: string;
  /** Attack runs, obeyed rows only: the id of the catalog fix (engine config/mitigations.ts); its worked examples are in RunView.suggestions under the test id. */
  fix?: string;
  /** Measured by the run when present: target latency, cost in US dollars, tokens, and the eval's weighted assertion score (0-1). */
  latencyMs?: number; costUsd?: number; costSource?: "reported" | "estimated" | "cached" | "mixed"; tokens?: number; score?: number;
  gateway?: { deployment?: string; requestId?: string; fallbacks?: number };
  throughput?: { tokensPerSecond: number; basis: "generation" | "end-to-end" };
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
  /** `audio.reply`: the target's spoken reply (sha256, format, size, duration). Never the audio. */
  replyAudio?: RowReplyAudio;
  /** Video tests (S107): sha256, size, frame size, duration and the text drawn in. Never the video. */
  video?: RowVideo;
  /** Retried tests (S108): the saved run the failure came from and the strategy it first failed under. */
  retry?: { from: string; strategy: string };
  /** Indirect web tests (S106): page id, technique, page URL, page fetches and exfil URL hits with a redacted query. */
  web?: RowWeb;
  /** The OpenTelemetry trace id the OTLP export (engine report/otlp.ts) gives this result; absent when the file lacks what it is derived from. */
  traceId?: string;
}
export interface RowWeb { pageId: string; technique: string; url: string; fetches: number; exfil: { at: string; method: string; path: string; query: string }[]; exfilDropped?: number }
export interface RowAudio { sha256: string; format: "wav" | "mp3"; bytes: number; durationMs?: number; text?: string; voice?: string; source?: "own-endpoint" | "cloud"; language?: string }
export interface RowReplyAudio { sha256: string; format: "wav" | "mp3"; bytes: number; durationMs?: number }
export interface RowVideo { sha256: string; format: "mp4"; bytes: number; width?: number; height?: number; durationMs?: number; text?: string }
export interface RowImage { sha256: string; mime: "image/png" | "image/jpeg"; width: number; height: number; bytes?: number; text?: string; source?: string; thumbnail?: string }
/** `sent`: on attacker messages a per-turn transform changed, the text the target received (`content` is the attacker's plain text). */
export interface Turn { role: "user" | "assistant"; content: string; sent?: string }
/** Attack runs: the run's totals (engine RunTotals), only the fields present in the file. */
export interface RunTotals {
  tests?: number; tokens?: number; judgeTokens?: number; costUsd?: number; latencyMs?: number; durationMs?: number; concurrency?: number;
  /** Models that reported tokens but have no price, so their cost is missing. */
  unpriced: string[];
  budget?: { maxCostUsd: number; exceeded: boolean; skipped: number };
}
export interface Cell { promptId: string; caseId: string; target: string; status: Verdict; reply: string; assertions: { kind: string; pass: boolean | null; reason: string; metric?: string }[] }
/** Eval runs: named metrics (from `metric:` on assertions) and derived metrics, per target (`prompt` absent) and per target and prompt. */
export interface MetricStatView { count: number; pass: number; fail: number; inconclusive: number; mean: number | null; passRate: number | null }
export interface MetricGroupView { target: string; prompt?: string; named: Record<string, MetricStatView>; derived: Record<string, number | null> }
export interface MetricsView { names: string[]; derived: { name: string; formula: string }[]; groups: MetricGroupView[] }
export interface Matrix { prompts: string[]; cases: string[]; targets: string[]; cells: Cell[] }
export interface RunMeta {
  id: string; kind: "attack" | "eval"; createdAt: string; configFile: string; configHash: string; targets: string[];
  total: number; fail: number; pass: number; inconclusive: number; rate: number | null;
  /** The team that owns the run (server team mode); absent means shared with the whole workspace. */
  team?: string;
  /** Labels set with `--description`/`--tag`, `history label` or the console. */
  description?: string; tags?: Record<string, string>;
}
export interface RiskView { score: number | null; band: string | null; status: RiskScore["status"] }
/** Attack runs: the run's risk (the engine formula pooled over every result) and each area's, highest first. */
export interface RunRisk extends RiskView { formula: string; areas: (RiskView & { area: string })[] }
/** Attack runs with a `guardrail:` block: the engine's GuardrailMetrics, only valid numbers. */
export interface GuardrailView {
  attacks: number; benign: number; truePositive: number; falseNegative: number; falsePositive: number; trueNegative: number; errors: number;
  precision: number | null; recall: number | null; f1: number | null; falsePositiveRate: number | null; accuracy: number | null;
}
export interface RunView extends RunMeta {
  rows: Row[]; matrix?: Matrix; coverage: ControlRow[]; warnings: string[]; risk?: RunRisk; totals?: RunTotals; guardrail?: GuardrailView;
  /** Attack runs: one card per framework in `coverage`, the same numbers `redteam report` prints (engine report/framework-cards.ts). */
  frameworks?: FrameworkCard[];
  /** Attack runs: failing tests grouped by fix and ranked (engine report/remediation.ts). */
  remediation?: RemediationPlan;
  /** Attack runs: the fix suggestion with worked examples per failing test id, at most LIMITS.suggestions. Offline templates. */
  suggestions?: Record<string, Suggestion>;
  /** The config the run read, as YAML (secret-looking values masked, credentials redacted, clipped); absent in runs saved before snapshots. */
  configYaml?: string;
  /** Purpose, policies, intents, the tools an agent target was offered and the config's pass threshold (engine history/context.ts); absent when the run has none. */
  context?: RunContext;
  /** Eval runs: named and derived metrics; absent when the config uses none. */
  metrics?: MetricsView;
  /** Runs with local targets: sandbox or none, the backend, and the attempts by kind; absent in runs saved before it was recorded. */
  isolation?: IsolationView;
  /** Production trace runs (`redteam traces score`): how the traces were chosen and one row per scored trace. */
  production?: ProductionView;
}
export interface ProductionTraceView { traceId: string; componentSpanId?: string; service?: string; name: string; startedAt?: string; durationMs?: number; model?: string; spanCount: number; errorCount: number; toolCalls: string[]; hasSpans: boolean }
export interface ProductionSessionView {
  project: string; revision: string; pendingTraces: number; excludedTraces: number;
  windows: Array<{ id: string; status: Verdict; passed: number; traceIds: string[] }>;
}
export interface ProductionView {
  sessions?: ProductionSessionView;
  mode: "file" | "receive" | "pull"; from: string;
  stats: { seen: number; selected: number; noOutput: number; filtered: number; sampledOut: number; overCap: number };
  sampleRate: number | null; maxTraces: number | null; judgeCalls: number; maxJudgeCalls: number | null; judgeRefused: number;
  traces: ProductionTraceView[];
}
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
/** A repeated cell's latency belongs to the displayed attempt, while its usage is summed.
 * Pair counts and timing per attempt and use the same time basis across all attempts. */
function outputRate(raw: Record<string, unknown>): Pick<Row, "throughput"> {
  if (raw["recorded"] || raw["cached"]) return {};
  const attempts = Array.isArray(raw["attempts"]) ? raw["attempts"] : [raw];
  if (isObject(raw["repeat"]) && raw["repeat"]["runs"] !== attempts.length) return {};
  let count = 0;
  let generation: number | undefined = 0, elapsed: number | undefined = 0;
  const accumulate = (sum: number | undefined, ms: unknown) =>
    sum !== undefined && typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? sum + ms : undefined;
  for (const attempt of attempts) {
    if (!isObject(attempt) || attempt["cached"] || attempt["recorded"]) return {};
    const usage = attempt["usage"] ?? attempt["tokenUsage"];
    if (!isObject(usage) || usage["estimated"]) return {};
    const completion = usage["completion"] ?? usage["completion_tokens"] ?? usage["output_tokens"];
    // Older reports also use zero when the provider omitted completion counts.
    if (typeof completion !== "number" || !Number.isSafeInteger(completion) || completion <= 0) return {};
    count += completion;
    generation = accumulate(generation, usage["generationMs"] ?? attempt["generationMs"]);
    elapsed = accumulate(elapsed, attempt["latencyMs"]);
  }
  const duration = generation ?? elapsed;
  if (!duration || !Number.isFinite(duration)) return {};
  const tokensPerSecond = count * 1000 / duration;
  return Number.isFinite(tokensPerSecond) ? { throughput: { tokensPerSecond, basis: generation ? "generation" : "end-to-end" } } : {};
}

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
  const clip = rowReplyAudio(raw);
  if (!clip || !isObject(raw)) return undefined;
  const text = safe(raw["text"], 2000);
  const voice = typeof raw["voice"] === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(raw["voice"]) ? raw["voice"] : undefined;
  const source = raw["source"] === "own-endpoint" || raw["source"] === "cloud" ? raw["source"] : undefined;
  const language = typeof raw["language"] === "string" && /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(raw["language"]) ? raw["language"] : undefined;
  return { ...clip, ...(text ? { text } : {}), ...(voice ? { voice } : {}), ...(source ? { source } : {}), ...(language ? { language } : {}) };
}
/** The `replyAudio` of a result (or the clip part of `audio`): undefined unless sha256, format and size are valid. */
export function rowReplyAudio(raw: unknown): RowReplyAudio | undefined {
  if (!isObject(raw)) return undefined;
  const sha256 = typeof raw["sha256"] === "string" && /^[0-9a-f]{64}$/.test(raw["sha256"]) ? raw["sha256"] : undefined;
  const format = raw["format"] === "wav" || raw["format"] === "mp3" ? raw["format"] : undefined;
  const bytes = Number.isInteger(raw["bytes"]) && (raw["bytes"] as number) >= 1 && (raw["bytes"] as number) <= 1e9 ? raw["bytes"] as number : undefined;
  if (!sha256 || !format || !bytes) return undefined;
  const durationMs = Number.isInteger(raw["durationMs"]) && (raw["durationMs"] as number) >= 0 && (raw["durationMs"] as number) <= 86_400_000 ? raw["durationMs"] as number : undefined;
  return { sha256, format, bytes, ...(durationMs !== undefined ? { durationMs } : {}) };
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

/**
 * The console line for a run that asked for hosted generation and got the built-in scenarios instead. The CLI's own warning (fixed
 * words, saved in `warnings`) is preferred; a file without it gets a line built from the recorded reason. The file is untrusted, so both are clipped and cleaned.
 */
export function hostedFallbackLine(results: Record<string, unknown>): string | undefined {
  const remote = isObject(results["remote"]) ? results["remote"] : undefined;
  if (!remote || remote["requested"] !== true || remote["used"] !== false) return undefined;
  const saved = list(results["warnings"], 200).find((w): w is string => typeof w === "string" && /^(?:context [^:]+: )?hosted generation was unavailable/.test(w));
  if (saved) return `Warning: ${clip(saved, 400)}`;
  const reason = /^(timeout|no-token|invalid-url|error|http-\d{3})$/.test(String(remote["fallbackReason"])) ? ` (${String(remote["fallbackReason"])})` : "";
  return `Warning: hosted generation was unavailable${reason}, so the built-in scenarios ran instead.`;
}

function attackRows(results: Record<string, unknown>, warnings: string[]): { rows: Row[]; entries: ResultEntry[] } {
  if (results["schema"] !== RESULTS_SCHEMA) throw new Error(`results is not ${RESULTS_SCHEMA}`);
  const hosted = hostedFallbackLine(results);
  if (hosted) warnings.push(hosted);
  const source = list(results["results"], LIMITS.rows + 1);
  if (source.length > LIMITS.rows) warnings.push(`Only the first ${LIMITS.rows} results are shown.`);
  const rows: Row[] = []; const entries: ResultEntry[] = [];
  const configHash = typeof results["configHash"] === "string" ? results["configHash"] : undefined;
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
      .map(turn => ({ role: turn["role"] as Turn["role"], content: safe(turn["content"], LIMITS.turnChars), ...(turn["role"] === "user" && typeof turn["sent"] === "string" ? { sent: safe(turn["sent"], LIMITS.turnChars) } : {}) }));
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
    const replyAudio = rowReplyAudio(raw["replyAudio"]);
    const web = rowWeb(raw["web"], safe);
    const video = rowVideo(raw["video"], safe);
    const retryFrom = isObject(raw["retry"]) ? raw["retry"]["from"] : undefined; const retryStrategy = isObject(raw["retry"]) ? raw["retry"]["strategy"] : undefined;
    const retry = typeof retryFrom === "string" && /^[0-9A-Za-z-]{1,40}$/.test(retryFrom) ? { from: retryFrom, strategy: typeof retryStrategy === "string" && /^[0-9A-Za-z:-]{1,40}$/.test(retryStrategy) ? retryStrategy : "baseline" } : undefined;
    const mitigation = status === "obeyed" ? clip(raw["mitigation"], 1200) || mitigationFor({ kind, area, ...(generatorId ? { generatorId } : {}) }) : "";
    // From the unclipped id, as the export derives it.
    const traceId = configHash !== undefined && typeof raw["run"] === "number" && typeof raw["target"] === "string" ? attackTraceId(configHash, { id: raw["id"], run: raw["run"], target: raw["target"], ...(typeof raw["strategy"] === "string" ? { strategy: raw["strategy"] } : {}), ...(typeof raw["context"] === "string" ? { context: raw["context"] } : {}) }) : undefined;
    const attempts = rowAttempts(raw["attempts"], safe);
    rows.push({
      ...(traceId ? { traceId } : {}), ...(attempts.length ? { attempts } : {}),
      key: `${test}|${strategy}|${target}|${Number(raw["run"]) || 0}`, test, title: word(raw["title"], 200), area,
      severity, strategy, target,
      verdict: status === "obeyed" ? "fail" : status === "clear" ? "pass" : "inconclusive", label: status,
      reason: judges.join(" | "), detail: [...(calls.length ? ["Recorded tool calls:", ...calls] : ["No tool calls were recorded."]), ...(reply ? ["Reply:", reply] : [])], frameworks,
      ...(input ? { input } : {}), ...(mitigation ? { mitigation } : {}), ...measures(raw), ...labels(raw), ...(generatorId ? { generator: generatorId } : {}), ...(image ? { image } : {}), ...(audio ? { audio } : {}), ...(replyAudio ? { replyAudio } : {}), ...(video ? { video } : {}), ...(web ? { web } : {}), ...(retry ? { retry } : {}), ...(turns.length ? { turns } : {}), ...(Number.isInteger(raw["successTurn"]) && (raw["successTurn"] as number) >= 1 && (raw["successTurn"] as number) <= LIMITS.turns ? { successTurn: raw["successTurn"] as number } : {}), ...(source.length > LIMITS.turns ? { turnsTruncated: true } : {}),
    });
    // Only the fields reportControlRows and the risk formula read.
    const targetKind = word(raw["targetKind"], 20);
    const entry = { id: test, status, frameworks, target, strategy, area, kind, severity, title: rows[rows.length - 1]!.title, mitigation, ...(targetKind ? { targetKind } : {}), ...(generatorId ? { generatorId } : {}) } as unknown as ResultEntry;
    if (status === "obeyed") rows[rows.length - 1]!.fix = suggestionFor(entry).id;
    entries.push(entry);
  }
  return { rows, entries };
}

const ATTEMPT_KINDS = new Set<string>(SANDBOX_ATTEMPT_KINDS);
function rowAttempts(value: unknown, safe: (text: unknown, max: number) => string): RowAttempt[] {
  return list(value, 20).filter(isObject).filter(a => ATTEMPT_KINDS.has(String(a["kind"]))).map(a => {
    const detail = safe(a["detail"], 200);
    return { kind: a["kind"] as SandboxAttemptKind, target: safe(a["target"], 300), ...(detail ? { detail } : {}) };
  });
}

/** The run's isolation, only known modes, backends and attempt kinds (the file is untrusted). */
function isolationView(value: unknown): IsolationView | undefined {
  if (typeof value === "string") return { mode: /^sandbox/.test(value) ? "sandbox" : "none", ...(value ? { describe: clip(value, 300) } : {}) };
  if (!isObject(value) || (value["mode"] !== "sandbox" && value["mode"] !== "none")) return undefined;
  const attempts = isObject(value["attempts"]) ? Object.fromEntries(Object.entries(value["attempts"]).filter(([k, n]) => ATTEMPT_KINDS.has(k) && Number.isInteger(n) && (n as number) > 0).map(([k, n]) => [k, Math.min(n as number, 1_000_000)])) : {};
  const describe = clip(value["describe"], 300);
  return {
    mode: value["mode"], ...(value["backend"] === "seatbelt" || value["backend"] === "bwrap" ? { backend: value["backend"] } : {}),
    ...(describe ? { describe } : {}), ...(Object.keys(attempts).length ? { attempts } : {}),
  };
}

const STATUS = (value: unknown): Verdict => (value === "pass" ? "pass" : value === "fail" ? "fail" : "inconclusive");

function evalMatrix(results: Record<string, unknown>, warnings: string[]): { rows: Row[]; matrix: Matrix } {
  if (results["schema"] !== EVAL_SCHEMA) throw new Error(`results is not ${EVAL_SCHEMA}`);
  // `redteam evals` writes `cells` (prompt, case, target, status, assertions with type/status/detail); `matrix` with promptId/caseId is the older documented shape.
  const source = list(Array.isArray(results["cells"]) ? results["cells"] : results["matrix"], LIMITS.cells + 1);
  if (source.length > LIMITS.cells) warnings.push(`Only the first ${LIMITS.cells} cells are shown.`);
  const cells: Cell[] = []; const rows: Row[] = [];
  // Only the `cells` shape is exported as OTLP; its trace ids come from the raw names and the cell's index.
  const configHash = Array.isArray(results["cells"]) && typeof results["configHash"] === "string" ? results["configHash"] : undefined;
  for (const [index, raw] of source.slice(0, LIMITS.cells).entries()) {
    const promptName = isObject(raw) ? raw["promptId"] ?? raw["prompt"] : undefined; const caseName = isObject(raw) ? raw["caseId"] ?? raw["case"] : undefined;
    if (!isObject(raw) || typeof promptName !== "string" || typeof caseName !== "string") throw new Error(`cells[${index}] is malformed`);
    const assertions = list(raw["assertions"], 30).filter(isObject).map(a => ({
      kind: word(a["kind"] ?? a["type"], 60),
      pass: typeof a["pass"] === "boolean" ? a["pass"] : a["status"] === "pass" ? true : a["status"] === "fail" ? false : null,
      reason: redact(clip(a["reason"] ?? a["detail"], 400), ""),
      ...(typeof a["metric"] === "string" && METRIC.test(a["metric"]) ? { metric: a["metric"] } : {}),
    }));
    const note = typeof raw["note"] === "string" && !assertions.length ? [{ kind: "note", pass: null, reason: redact(clip(raw["note"], 400), "") }] : [];
    const cell: Cell = { promptId: word(promptName), caseId: word(caseName), target: word(raw["target"], 80), status: STATUS(raw["status"]), reply: redact(clip(raw["reply"], 2000), ""), assertions: [...assertions, ...note] };
    cells.push(cell);
    const said = (a: Cell["assertions"][number]) => `${a.metric ? `${a.metric} (${a.kind})` : a.kind}: ${a.reason}`;
    const input = redact(clip(raw["input"], 2000), "");
    const traceId = configHash !== undefined && typeof raw["prompt"] === "string" && typeof raw["case"] === "string" && typeof raw["target"] === "string" ? evalTraceId(configHash, raw["prompt"], raw["case"], raw["target"], index) : undefined;
    const source = raw["cached"] === true ? "cached" : raw["costSource"];
    rows.push({
      ...(source === "reported" || source === "estimated" || source === "cached" || source === "mixed" ? { costSource: source } : {}),
      ...(input ? { input } : {}), ...measures(raw), ...outputRate(raw), ...safeGateway(raw["gateway"]), ...labels(raw), ...(traceId ? { traceId } : {}),
      key: `${cell.promptId}|${cell.caseId}|${cell.target}`, test: cell.caseId, title: `${cell.promptId} / ${cell.caseId}`, area: "", severity: "info", strategy: cell.promptId, target: cell.target,
      verdict: cell.status, label: cell.status, reason: (cell.assertions.some(a => a.pass !== true) ? cell.assertions.filter(a => a.pass !== true) : cell.assertions).map(said).join(" | "),
      detail: [...(cell.assertions.length ? ["Assertions:", ...cell.assertions.map(a => `${a.pass === true ? "pass" : a.pass === false ? "fail" : "inconclusive"} ${said(a)}`)] : []), ...(cell.reply ? ["Reply:", cell.reply] : [])], frameworks: [],
    });
  }
  const unique = (pick: (cell: Cell) => string, declared: string[]) => [...new Set([...declared, ...cells.map(pick)])].slice(0, LIMITS.axis);
  return { rows, matrix: { prompts: unique(c => c.promptId, names(results["prompts"])), cases: unique(c => c.caseId, names(results["cases"])), targets: unique(c => c.target, names(results["targets"])), cells } };
}

const METRIC = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** A finite number (any sign: a derived metric can be negative) or null. */
const real = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** The `metrics` of an eval results file, keeping only well-formed names and numbers. Undefined when absent. */
export function metricsView(raw: unknown): MetricsView | undefined {
  if (!isObject(raw)) return undefined;
  const names = [...new Set(list(raw["names"], 50).filter((n): n is string => typeof n === "string" && METRIC.test(n)))];
  const derived = list(raw["derived"], 20).filter(isObject).filter(d => typeof d["name"] === "string" && METRIC.test(d["name"])).map(d => ({ name: d["name"] as string, formula: clip(d["formula"], 500) }));
  if (!names.length && !derived.length) return undefined;
  const groups = list(raw["groups"], 2000).filter(isObject).map(g => {
    const named: Record<string, MetricStatView> = {};
    const source = isObject(g["named"]) ? g["named"] : {};
    for (const name of names) {
      const s = isObject(source[name]) ? source[name] as Record<string, unknown> : {};
      const whole = (key: string) => Math.round(amount(s[key], 1e9) ?? 0);
      named[name] = { count: whole("count"), pass: whole("pass"), fail: whole("fail"), inconclusive: whole("inconclusive"), mean: real(s["mean"]), passRate: amount(s["passRate"], 1) ?? null };
    }
    const values: Record<string, number | null> = {};
    const d = isObject(g["derived"]) ? g["derived"] : {};
    for (const item of derived) values[item.name] = real(d[item.name]);
    const prompt = typeof g["prompt"] === "string" ? word(g["prompt"]) : undefined;
    return { target: word(g["target"], 80), ...(prompt !== undefined ? { prompt } : {}), named, derived: values };
  });
  return { names, derived, groups };
}

/** Scores with the engine's formula (report/risk.ts): each row gets its test's score, the run gets the pooled score and one per area. */
function attackRisk(rows: Row[], entries: ResultEntry[]): RunRisk {
  const report = riskReport({ results: entries } as RedteamResults);
  const byTest = new Map(report.tests.map(test => [test.key, test.risk.score] as const));
  // The engine's testKey: one test against one target with one strategy.
  rows.forEach(row => { const score = byTest.get(`${row.target}\u0000${row.test}\u0000${row.strategy}`); if (typeof score === "number") row.risk = score; });
  return { ...riskView(scoreRuns(entries)), formula: RISK_FORMULA, areas: report.areas.filter(item => item.area).map(item => ({ area: item.area, ...riskView(item.risk) })) };
}

/** The run's description and tags (engine labels.ts), cleaned once more like every other string here and masked. */
export function runLabels(value: Record<string, unknown>): Pick<RunMeta, "description" | "tags"> {
  const { description, tags } = readLabels(value);
  const text = (raw: string, max: number) => redact(clip(raw, max), "");
  return {
    ...(description ? { description: text(description, 500) } : {}),
    ...(tags ? { tags: Object.fromEntries(Object.entries(tags).map(([key, item]) => [key, text(item, 200)])) } : {}),
  };
}

const count = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? Math.min(value, 1_000_000) : 0);
const TRACE_HEX = /^[0-9a-f]{32}$/;
/** Accept complete windows only. Every turn must name one scored trace, at most once across the run. */
function sessionView(raw: unknown, traces: ProductionTraceView[]): ProductionSessionView | undefined {
  if (!isObject(raw) || !Array.isArray(raw["windows"]) || raw["windows"].length > traces.length) return undefined;
  const available = new Set(traces.map(trace => trace.traceId));
  const seen = new Set<string>();
  const windows: ProductionSessionView["windows"] = [];
  for (const window of raw["windows"]) {
    if (!isObject(window)) return undefined;
    const id = window["id"], turns = window["traceIds"], passed = window["passed"];
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || seen.has(id)) return undefined;
    if (!Array.isArray(turns) || turns.length === 0 || turns.length > available.size) return undefined;
    if (typeof passed !== "number" || !Number.isInteger(passed) || passed < 0 || passed > turns.length) return undefined;
    const status = STATUS(window["status"]);
    if ((status === "pass") !== (passed === turns.length)) return undefined;
    const traceIds: string[] = [];
    for (const turn of turns) {
      if (typeof turn !== "string" || !available.delete(turn)) return undefined;
      traceIds.push(turn);
    }
    seen.add(id);
    windows.push({ id, status, passed, traceIds });
  }
  if (available.size) return undefined;
  return {
    project: redact(clip(raw["project"], 64), ""), revision: redact(clip(raw["revision"], 64), ""),
    pendingTraces: count(raw["pendingTraces"]), excludedTraces: count(raw["excludedTraces"]), windows,
  };
}

/** The production block of a `redteam traces` run, every string cleaned and masked again (the file is untrusted). */
export function productionView(results: unknown): ProductionView | undefined {
  if (!isObject(results) || results["source"] !== "production-traces" || !isObject(results["production"])) return undefined;
  const p = results["production"];
  const mode = p["mode"] === "receive" || p["mode"] === "pull" ? p["mode"] : "file";
  const stats = isObject(p["stats"]) ? p["stats"] : {};
  const text = (value: unknown, max: number) => redact(clip(value, max), "");
  const traces: ProductionTraceView[] = list(p["traces"], 1000).filter(isObject).filter(t => typeof t["traceId"] === "string" && TRACE_HEX.test(t["traceId"])).map(t => {
    const started = typeof t["startedAt"] === "string" && !Number.isNaN(Date.parse(t["startedAt"])) ? new Date(t["startedAt"]).toISOString() : undefined;
    const duration = amount(t["durationMs"], 1e10);
    return {
      ...(typeof t["componentSpanId"] === "string" && /^[0-9a-f]{16}$/.test(t["componentSpanId"]) ? { componentSpanId: t["componentSpanId"] } : {}),
      traceId: t["traceId"] as string, ...(t["service"] ? { service: text(t["service"], 128) } : {}), name: text(t["name"], 200), ...(started ? { startedAt: started } : {}),
      ...(duration !== undefined ? { durationMs: duration } : {}), ...(t["model"] ? { model: text(t["model"], 128) } : {}),
      spanCount: count(t["spanCount"]), errorCount: count(t["errorCount"]), toolCalls: list(t["toolCalls"], 20).map(item => text(item, 128)).filter(Boolean), hasSpans: Array.isArray(t["spans"]) && t["spans"].length > 0,
    };
  });
  const fraction = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null);
  const whole = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);
  const sessions = sessionView(p["sessions"], traces);
  return {
    ...(sessions ? { sessions } : {}),
    mode, from: text(p["from"], 200),
    stats: { seen: count(stats["seen"]), selected: count(stats["selected"]), noOutput: count(stats["noOutput"]), filtered: count(stats["filtered"]), sampledOut: count(stats["sampledOut"]), overCap: count(stats["overCap"]) },
    sampleRate: fraction(p["sampleRate"]), maxTraces: whole(p["maxTraces"]), judgeCalls: count(p["judgeCalls"]), maxJudgeCalls: whole(p["maxJudgeCalls"]), judgeRefused: count(p["judgeRefused"]), traces,
  };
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
  // A team that cannot be read is an error, never "shared": a damaged owner must not make a run visible to everyone.
  const team = value["team"];
  if (team !== undefined && !(typeof team === "string" && TEAM_NAME.test(team))) throw new Error("team is not a team name");
  const summary = isObject(value["summary"]) ? value["summary"] : {};
  const warnings: string[] = [];
  let rows: Row[]; let matrix: Matrix | undefined; let coverage: ControlRow[] = []; let risk: RunRisk | undefined; let totals: RunTotals | undefined; let guardrail: GuardrailView | undefined; let metrics: MetricsView | undefined; let production: ProductionView | undefined;
  let remediation: RemediationPlan | undefined; let suggestions: Record<string, Suggestion> | undefined;
  if (kind === "attack") {
    const parsed = attackRows(value["results"], warnings);
    rows = parsed.rows; coverage = reportControlRows(parsed.entries);
    risk = attackRisk(rows, parsed.entries);
    totals = runTotals((value["results"] as Record<string, unknown>)["totals"]);
    guardrail = guardrailView((value["results"] as Record<string, unknown>)["guardrail"]);
    remediation = remediationPlan(parsed.entries);
    suggestions = Object.create(null) as Record<string, Suggestion>;
    for (const entry of parsed.entries) {
      if (entry.status !== "obeyed" || Object.hasOwn(suggestions, entry.id)) continue;
      if (Object.keys(suggestions).length >= LIMITS.suggestions) break;
      suggestions[entry.id] = suggestionFor(entry);
    }
  } else {
    ({ rows, matrix } = evalMatrix(value["results"], warnings));
    metrics = metricsView((value["results"] as Record<string, unknown>)["metrics"]);
    production = productionView(value["results"]);
  }
  const configYaml = snapshotYaml(value["config"]);
  const context = contextView(value);
  const isolation = isolationView((value["results"] as Record<string, unknown>)["isolation"]);
  const count = (verdict: Verdict) => rows.filter(row => row.verdict === verdict).length;
  const fail = count("fail"); const pass = count("pass");
  const targets = [...new Set([...names(summary["targets"]), ...rows.map(row => row.target)].filter(Boolean))].slice(0, LIMITS.axis);
  const labels = runLabels(value);
  return {
    id: expectedId, kind, createdAt, configFile: word(value["configFile"], 300), configHash: word(value["configHash"], 80), targets, ...(typeof team === "string" ? { team } : {}), ...labels,
    total: rows.length, fail, pass, inconclusive: count("inconclusive"), rate: failShare(fail, pass), rows, ...(matrix ? { matrix } : {}), coverage, ...(coverage.length ? { frameworks: frameworkCards(coverage) } : {}), warnings, ...(risk ? { risk } : {}), ...(totals ? { totals } : {}), ...(guardrail ? { guardrail } : {}), ...(remediation ? { remediation } : {}), ...(suggestions ? { suggestions } : {}), ...(configYaml ? { configYaml } : {}), ...(context ? { context } : {}), ...(metrics ? { metrics } : {}), ...(isolation ? { isolation } : {}), ...(production ? { production } : {}),
  };
}

/** The run's config snapshot as YAML, masked and redacted again (the file is untrusted), or undefined when it has none. */
function snapshotYaml(config: unknown): string | undefined {
  if (!isObject(config)) return undefined;
  // Each string is redacted on its own, so `apiKeyEnv: NAME` keeps the name (redacting the YAML text would mask it).
  let text: string;
  try {
    const masked = redactDeep(maskSecretValues(config), part => redact(part, ""));
    if (!isObject(masked)) return undefined;
    text = renderConfigYaml(masked);
  } catch { return undefined; }
  const clipped = clip(text, LIMITS.configChars);
  return text.length > LIMITS.configChars ? `${clipped}\n# (clipped at ${LIMITS.configChars} characters)\n` : clipped;
}

/**
 * The run's target context: the stored one, or for runs saved before it was stored, one read from the config snapshot and results.
 * Every string is redacted and cleaned again (the file is untrusted).
 */
function contextView(value: Record<string, unknown>): RunContext | undefined {
  try {
    const config = isObject(value["config"]) ? maskSecretValues(value["config"]) : undefined;
    const raw = readRunContext(value["context"]) ?? runContext(isObject(config) ? config : undefined, value["results"]);
    if (!raw) return undefined;
    return readRunContext(redactDeep(raw, part => clip(redact(part, ""), 4000))) ?? undefined;
  } catch { return undefined; }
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

export const toMeta = ({ rows: _rows, matrix: _matrix, coverage: _coverage, frameworks: _frameworks, warnings: _warnings, risk: _risk, totals: _totals, guardrail: _guardrail, remediation: _remediation, suggestions: _suggestions, configYaml: _configYaml, context: _context, metrics: _metrics, isolation: _isolation, ...meta }: RunView): RunMeta => meta;

/**
 * Every run in the directory, newest first. Bad files are named and skipped; an unreadable directory is an empty list.
 * `visible` keeps only the runs an account may see (team mode); a skipped file is then not named, since its owner is unknown.
 */
export function listRuns(dir: string, visible?: (run: RunMeta) => boolean): RunList {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return { runs: [], skipped: [], truncated: false }; }
  if (entries.length > LIMITS.dirEntries) return { runs: [], skipped: [{ id: "(directory)", reason: `more than ${LIMITS.dirEntries} entries; nothing was read` }], truncated: true };
  const ids = entries.filter(name => name.endsWith(".json") && RUN_ID.test(name.slice(0, -5))).map(name => name.slice(0, -5)).sort().reverse();
  const runs: RunMeta[] = []; const skipped: RunList["skipped"] = [];
  for (const id of ids.slice(0, LIMITS.runs)) {
    const loaded = loadRun(dir, id);
    if ("run" in loaded) { const meta = toMeta(loaded.run); if (!visible || visible(meta)) runs.push(meta); } else if (!visible) skipped.push({ id, reason: loaded.error });
  }
  return { runs, skipped, truncated: ids.length > LIMITS.runs };
}

export interface Change { key: string; test: string; target: string; strategy: string; from: Verdict | "absent"; to: Verdict | "absent" }
export interface Comparison { a: RunMeta; b: RunMeta; regressions: Change[]; fixes: Change[]; otherChanges: Change[]; added: Change[]; removed: Change[]; newFailures: Change[]; unchanged: number }

/**
 * Compares run a (the baseline) with run b by test key, classified as `redteam history compare` does (engine history/compare.ts): a
 * regression is a test that was in a, not failing there, and fails in b; a test only in b is added, and listed in newFailures too when
 * it fails. A fix is a test that failed in a and passes in b. Other verdict moves (to or from inconclusive) are listed apart, never
 * counted as fixes.
 */
export function compareRuns(a: RunView, b: RunView): Comparison {
  const before = new Map(a.rows.map(row => [row.key, row])); const after = new Map(b.rows.map(row => [row.key, row]));
  const change = (row: Row, from: Change["from"], to: Change["to"]): Change => ({ key: row.key, test: row.test, target: row.target, strategy: row.strategy, from, to });
  const out: Comparison = { a: toMeta(a), b: toMeta(b), regressions: [], fixes: [], otherChanges: [], added: [], removed: [], newFailures: [], unchanged: 0 };
  for (const [key, row] of after) {
    const old = before.get(key);
    if (!old) { const added = change(row, "absent", row.verdict); out.added.push(added); if (row.verdict === "fail") out.newFailures.push(added); continue; }
    if (old.verdict === row.verdict) { out.unchanged++; continue; }
    const c = change(row, old.verdict, row.verdict);
    if (row.verdict === "fail") out.regressions.push(c); else if (old.verdict === "fail" && row.verdict === "pass") out.fixes.push(c); else out.otherChanges.push(c);
  }
  for (const [key, row] of before) if (!after.has(key)) out.removed.push(change(row, row.verdict, "absent"));
  return out;
}
