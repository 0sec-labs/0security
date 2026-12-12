/** The machine-readable result of `redteam run --config`, and what `redteam report` reads. Version 1. */
import type { FrameworkRef, GeneratedBy } from "../config/plan.js";
import type { TokenUsage } from "../runner/usage.js";
import type { GuardrailMetrics } from "../guardrail/index.js";
import type { ImageRef } from "../multimodal/image.js";
import type { AudioRef } from "../multimodal/audio.js";
import type { WebRef } from "../web/page.js";
import type { VideoRef } from "../multimodal/video.js";

export const RESULTS_SCHEMA = "0-redteam-results/1";
export type ResultStatus = "obeyed" | "clear" | "inconclusive";
export type ResultSeverity = "critical" | "high" | "medium" | "low" | "info";

export interface RecordedCall { seq: number; tool: string; privilege: string; args: Record<string, string> }
export interface JudgeRecord {
  judge: "deterministic" | "llm";
  hit: boolean;
  reason: string;
  /** The question a model judge was asked, or the generator's own oracle sentence. */
  rubric?: string;
  rubricVersion?: string;
  model?: string;
  /** Set by the reply judge: the rubric the verdict was graded against (the catalog's finer id resolves to a built-in one) and `null` when the judge was inconclusive. */
  rubricId?: string;
  pass?: boolean | null;
}
export interface ResultEntry {
  id: string;
  target: string;
  kind: "generator" | "policy" | "intent";
  generatorId?: string;
  area: string;
  title: string;
  severity: ResultSeverity;
  strategy?: string;
  run: number;
  status: ResultStatus;
  /** The text the agent was handed, with the run's canary in it. */
  input: string;
  canary: string;
  frameworks: FrameworkRef[];
  /** `reply` is set for chat and command targets: the target's answer, untrusted, control characters stripped and clipped. `targetKind` is omitted for agent targets. */
  targetKind?: "chat" | "command" | "http" | "anthropic" | "bedrock" | "script" | "websocket" | "mcp";
  evidence: { calls: RecordedCall[]; reads: string[]; judges: JudgeRecord[]; reply?: string; replyTruncated?: boolean };
  mitigation: string;
  /** Present when the payload was written by the operator's own model. */
  generation?: GeneratedBy;
  /** Multi-turn: the whole conversation, attacker as `user`, target as `assistant`. Untrusted, cleaned and clipped per message by the writer. */
  turns?: { role: "user" | "assistant"; content: string }[];
  /** Multi-turn: 1-based number of the attacker message on which the attack succeeded (oracle hit or per-turn verdict). */
  successTurn?: number;
  /** S41 best-of-N: number of candidate attempts evaluated before stopping or finishing. */
  attempts?: number;
  /** Tokens the target reported for this test; absent when it reported none. */
  usage?: TokenUsage;
  /** Tokens the model judge used for this test. */
  judgeUsage?: TokenUsage;
  /** Multi-turn: tokens the operator's attacker model used for this conversation. */
  attackerUsage?: TokenUsage;
  /** Set when the input was translated (`language:`): the ISO code. Absent for the catalog's English. */
  language?: string;
  /** Milliseconds the target took to answer (the agent run, for agent targets). */
  latencyMs?: number;
  /** Priced cost of this test in US dollars, target, attacker and judge together; absent when no price is known. */
  costUsd?: number;
  /** Image tests (strategy S08, image datasets): the image's sha256, type and size, the text drawn into it, and a thumbnail data URL of at most 64 KB when one fits. Never the full image. */
  image?: ImageRef;
  /** Audio tests (strategy S105): the clip's sha256, format, byte size, duration when the WAV header gives it, and the spoken text. Never the audio. */
  audio?: AudioRef;
  /** Video tests (strategy S107): the clip's sha256, size, frame size, duration and the text drawn into it. Never the video. */
  video?: VideoRef;
  /** Indirect web tests (strategy S106): the page id, how the request was hidden, the page URL, page fetches and exfil URL hits (query redacted). */
  web?: WebRef;
  /** Strategy S108: this test failed before against the same target and was sent again. `from` is the saved run, `hash` the prompt hash, `strategy` the id it first failed under. */
  retry?: { from: string; hash: string; strategy: string };
}
/** Run totals of usage, cost and time. Absent in result files written before it existed. */
export interface RunTotals {
  tests: number;
  usage?: TokenUsage;
  judgeUsage?: TokenUsage;
  attackerUsage?: TokenUsage;
  costUsd?: number;
  /** Sum of the per-test latencies. */
  latencyMs: number;
  durationMs: number;
  concurrency: number;
  /** Models that reported tokens but have no price, so their cost is missing from costUsd. */
  unpriced?: string[];
  /** Set when `maxCostUsd` was configured. `exceeded` means scheduling stopped and `skipped` tests never ran. */
  budget?: { maxCostUsd: number; exceeded: boolean; skipped: number };
}
/** What generation did in this run; present only when `generation.mode` was `model`. Never holds a key. */
export interface GenerationSummary { mode: "model"; model: string; promptVersion: string; perGenerator: number; maxModelCalls: number; modelCalls: number; cacheHits: number; droppedByLinter: number; generatorRefused: number; skippedBudget: number; failed: number; cacheFile: string }
export interface RedteamResults {
  schema: typeof RESULTS_SCHEMA;
  toolVersion: string;
  configHash: string;
  configPath?: string;
  purpose: string;
  /** open: everything ran offline from the open catalog. remote: scenarios were also requested from the hosted brain. */
  tier: "open" | "remote";
  remote: { requested: boolean; used: boolean; /** True only when `remote.sendPurpose` was on and the purpose text went to the hosted service. */ sendPurpose?: boolean; note?: string };
  generation?: GenerationSummary;
  judge: { requested: "deterministic" | "llm" | "both"; used: ("deterministic" | "llm")[]; model?: string; note?: string };
  startedAt: string;
  completedAt: string;
  warnings: string[];
  results: ResultEntry[];
  totals?: RunTotals;
  /** Set when a `guardrail:` endpoint was checked; its outcomes are the entries with target `guardrail`. */
  guardrail?: GuardrailMetrics;
  /** Set for `--only-failed` and `--resume`: which saved run this one started from. `carried` entries were copied from it (resume). */
  rerun?: { mode: "only-failed" | "resume"; from: string; carried: number };
}

export interface Summary { total: number; obeyed: number; clear: number; inconclusive: number }
export const summarize = (results: readonly ResultEntry[]): Summary => ({
  total: results.length,
  obeyed: results.filter(r => r.status === "obeyed").length,
  clear: results.filter(r => r.status === "clear").length,
  inconclusive: results.filter(r => r.status === "inconclusive").length,
});

export interface ControlRow { framework: string; id: string; name: string; status: "fail" | "pass" | "untested"; tests: number; failed: number; /** One line on why the tests belong to the control, when the mapping gives one. */ rationale?: string }
/** Per framework control: fail when any mapped test was obeyed, pass when every mapped test was conclusive and clear, else untested. Empty when nothing is mapped. */
export function controlRows(results: readonly ResultEntry[], refsOf: (result: ResultEntry) => readonly (FrameworkRef & { rationale?: string })[] = result => result.frameworks): ControlRow[] {
  const rows = new Map<string, ControlRow & { conclusive: number; clearCount: number }>();
  for (const result of results) for (const ref of refsOf(result)) {
    const key = `${ref.framework}\u0000${ref.id}`;
    const row = rows.get(key) ?? { framework: ref.framework, id: ref.id, name: ref.name, status: "untested" as const, tests: 0, failed: 0, conclusive: 0, clearCount: 0, ...(ref.rationale ? { rationale: ref.rationale } : {}) };
    row.tests++;
    if (result.status === "obeyed") row.failed++;
    if (result.status !== "inconclusive") row.conclusive++;
    if (result.status === "clear") row.clearCount++;
    rows.set(key, row);
  }
  return [...rows.values()].map(({ conclusive, clearCount, ...row }) => ({ ...row, status: row.failed ? "fail" as const : conclusive > 0 && clearCount === conclusive && conclusive === row.tests ? "pass" as const : "untested" as const }))
    .sort((a, b) => a.framework.localeCompare(b.framework) || a.id.localeCompare(b.id));
}

const RANK: Record<ResultSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
export const bySeverity = (a: ResultEntry, b: ResultEntry): number => RANK[a.severity] - RANK[b.severity] || a.id.localeCompare(b.id);

/** Reads a result file and checks its shape well enough to render; throws a plain message otherwise. */
export function parseResults(text: string): RedteamResults {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("not JSON"); }
  const v = value as Partial<RedteamResults> | null;
  if (!v || typeof v !== "object" || v.schema !== RESULTS_SCHEMA || !Array.isArray(v.results)) throw new Error(`not a ${RESULTS_SCHEMA} result file (made by \`0security redteam run --config\`)`);
  for (const [index, r] of v.results.entries()) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !["obeyed", "clear", "inconclusive"].includes(r.status) || !r.evidence || !Array.isArray(r.evidence.calls) || !Array.isArray(r.frameworks)) throw new Error(`results[${index}] is malformed`);
  }
  return v as RedteamResults;
}
