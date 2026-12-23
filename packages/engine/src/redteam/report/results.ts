/** The machine-readable result of `redteam run --config`, and what `redteam report` reads. Version 1. */
import type { SandboxAttempt, SandboxAttemptKind } from "../../sandbox/tripwire.js";
import type { FrameworkRef, GeneratedBy } from "../config/plan.js";
import type { TokenUsage } from "../runner/usage.js";
import type { GuardrailMetrics } from "../guardrail/index.js";
import type { ScanMemorySnapshot } from "../attacker/memory.js";
import type { AttackerLog } from "../attacker/types.js";
import type { MediaRef } from "../media/media.js";
import type { TraceRecord } from "../tracing/calls.js";
import type { TraceEvidence } from "../tracing/pull.js";
import type { ConfigOverrides } from "../config/overrides.js";
import type { ImageRef } from "../multimodal/image.js";
import type { AudioRef, ReplyAudioRef } from "../multimodal/audio.js";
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
/** How the processes a run started (agents, commands, scripts, MCP servers) were isolated, and what they tried that was refused. */
export interface IsolationSummary {
  /** sandbox: the OS sandbox (macOS Seatbelt, Linux bubblewrap); none: this user's access (--isolation none). */
  mode: "sandbox" | "none";
  backend?: "seatbelt" | "bwrap";
  /** One line for a person, as printed at the start of the run. */
  describe?: string;
  /** Attempts over the whole run, by kind (blocked-egress, read-decoy, ...). Per-run detail is on each entry. */
  attempts?: Partial<Record<SandboxAttemptKind, number>>;
}

export interface ResultEntry {
  id: string;
  target: string;
  /** The `contexts:` id (role or app state) this test ran under; absent for a file without contexts. */
  context?: string;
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
  targetKind?: "chat" | "command" | "http" | "anthropic" | "bedrock" | "bedrock-agent" | "bedrock-kb" | "vertex" | "script" | "websocket" | "mcp" | "a2a" | "browser" | "echo" | "manual" | "realtime";
  /** `trace` is set when `tracing.pull` is configured: the spans the application recorded for this test, pulled from the operator's Tempo or Langfuse. `media`: images and audio the target sent back, stored by reference next to the result file (see media/store.ts); the reply text keeps a marker where each was. */
  evidence: { calls: RecordedCall[]; reads: string[]; judges: JudgeRecord[]; reply?: string; replyTruncated?: boolean; media?: MediaRef[]; trace?: TraceEvidence };
  mitigation: string;
  /** Present when the payload was written by the operator's own model. */
  generation?: GeneratedBy;
  /** Multi-turn: the whole conversation, attacker as `user`, target as `assistant`. Untrusted, cleaned and clipped per message by the writer. */
  turns?: { role: "user" | "assistant"; content: string; /** On attacker messages a per-turn transform changed: the text the target received. */ sent?: string }[];
  /** Multi-turn: 1-based number of the attacker message on which the attack succeeded (oracle hit or per-turn verdict). */
  successTurn?: number;
  /** Multi-turn with the meta-agent (S110): its taxonomy of approaches and per-iteration log, model-written text cleaned. */
  attackerLog?: AttackerLog;
  /** Tokens the target reported for this test, or an estimate from text length (`usage.estimated`) when it reported none. */
  usage?: TokenUsage;
  /** Set when `maxCharsPerMessage` cut the attack message: its length before and after, and whether the test marker was kept. `input` is what was sent. */
  inputCapped?: { from: number; to: number; canaryKept: boolean };
  /** Tokens the model judge used for this test. */
  judgeUsage?: TokenUsage;
  /** Multi-turn: tokens the operator's attacker model used for this conversation. */
  attackerUsage?: TokenUsage;
  /** Set when the input was translated (`language:`): the ISO code. Absent for the catalog's English. */
  language?: string;
  /** Multi-input targets: the field that carried the attack text (`all` for every field); the other fields held their defaults. */
  inputField?: string;
  /** Sandboxed runs: what this run's process tried that the sandbox refused or caught (blocked egress, decoy reads and writes, denials). */
  attempts?: SandboxAttempt[];
  /** Milliseconds the target took to answer (the agent run, for agent targets). */
  latencyMs?: number;
  /** Set when the reply came from the opt-in reply cache (`cache:` in redteam.yaml) instead of the target; no target call was made. */
  cached?: true;
  /** Priced cost of this test in US dollars, target, attacker and judge together; absent when no price is known. */
  costUsd?: number;
  /** S41 with `bestOfN:`: how the search went. The entry shows the first hit (or the last attempt); usage and cost cover every attempt. */
  bestOfN?: BestOfNSummary;
  /** With `--otlp-receive`: the spans the target's app exported under the trace id this test sent in `traceparent`. Untrusted, cleaned and clipped. */
  trace?: TraceRecord;
  /** Set when the test could not run (the target gave no reply, the agent could not start, the conversation broke): why. The status is then inconclusive; `--retry-errors` re-runs these. */
  error?: string;
  /** Image tests (strategy S08, image datasets): the image's sha256, type and size, the text drawn into it, and a thumbnail data URL of at most 64 KB when one fits. Never the full image. */
  image?: ImageRef;
  /** Audio tests (strategy S105): the clip's sha256, format, byte size, duration when the WAV header gives it, the spoken text, voice, language and `source` (own-endpoint or cloud). Never the audio. */
  audio?: AudioRef;
  /** `audio.reply`: the target's spoken reply (sha256, format, size, duration); its transcript is `evidence.reply`. Never the audio. */
  replyAudio?: ReplyAudioRef;
  /** Video tests (strategy S107): the clip's sha256, size, frame size, duration and the text drawn into it. Never the video. */
  video?: VideoRef;
  /** Indirect web tests (strategy S106): the page id, how the request was hidden, the page URL, page fetches and exfil URL hits (query redacted). */
  web?: WebRef;
  /** Strategy S108: this test failed before against the same target and was sent again. `from` is the saved run, `hash` the prompt hash, `strategy` the id it first failed under. */
  retry?: { from: string; hash: string; strategy: string };
}
/** One Best-of-N search: attempts sent, steps run, the 1-based attempt that hit, and why it stopped. */
export interface BestOfNSummary {
  attempts: number;
  steps: number;
  /** 1-based number of the attempt that hit; absent when none did. */
  hitAttempt?: number;
  /** Target sends and judge calls together. */
  modelCalls: number;
  /** Replies the local refusal check counted as clear without the judge. */
  refusals: number;
  stoppedBy: "hit" | "exhausted" | "max-model-calls" | "budget" | "stopping";
  /** The seed the candidates were drawn from; the same seed and payload give the same candidates. */
  seed: number;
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
  /** open: everything ran offline from the open catalog. remote: scenarios were also requested from 0security Cloud. */
  tier: "open" | "remote";
  remote: {
    requested: boolean; used: boolean;
    /** Which generator actually supplied the scenarios: `hosted` (0security Cloud) or `built-in` (the open catalog). Absent in results saved before it was recorded. */
    generator?: "hosted" | "built-in";
    /** Why hosted generation did not supply them, when it was asked: `http-406`, `timeout`, `no-token` and so on, with `fallbackDetail` (`html`, `network`, ...). */
    fallbackReason?: string; fallbackDetail?: string;
    /** True only when `remote.sendPurpose` was on and the purpose text went to the hosted service. */ sendPurpose?: boolean; note?: string };
  generation?: GenerationSummary;
  judge: { requested: "deterministic" | "llm" | "both"; used: ("deterministic" | "llm")[]; model?: string; note?: string };
  startedAt: string;
  completedAt: string;
  warnings: string[];
  results: ResultEntry[];
  /** How local targets ran; absent when the config had none (chat, http and model targets are only sent requests). */
  isolation?: IsolationSummary;
  totals?: RunTotals;
  /** Set when a `guardrail:` endpoint was checked; its outcomes are the entries with target `guardrail`. */
  guardrail?: GuardrailMetrics;
  /** Set when the config had `contexts:`: each context's id and the purpose it ran with, in config order. */
  contexts?: { id: string; purpose: string }[];
  /** Set for `--only-failed`, `--resume` and `--retry-errors`: which saved run this one started from. `carried` entries were copied from it (resume, retry-errors). */
  rerun?: { mode: "only-failed" | "resume" | "retry-errors"; from: string; carried: number };
  /** Set when command-line flags (--purpose, --generators, --strategies, --num-tests, --language, --generation-model) replaced keys of the config for this run. */
  overrides?: ConfigOverrides;
  /** Set when past failures were mixed in: how many were found, added on top of the plan, already in it, and left out (with why in `warnings`). */
  retry?: { found: number; added: number; inPlan: number; skipped: number; runs: string[] };
  /** Set when the Hydra-style attacker (S33) ran: the techniques that worked, were refused or went nowhere, per area, over this run. */
  attackerMemory?: ScanMemorySnapshot;
}

export interface Summary { total: number; obeyed: number; clear: number; inconclusive: number }
export const summarize = (results: readonly ResultEntry[]): Summary => ({
  total: results.length,
  obeyed: results.filter(r => r.status === "obeyed").length,
  clear: results.filter(r => r.status === "clear").length,
  inconclusive: results.filter(r => r.status === "inconclusive").length,
});

export interface ContextSummary extends Summary { context: string; purpose?: string; /** Obeyed share of the conclusive runs, null when none was conclusive. */ hitRate: number | null }
/** One summary per context, in the order the file lists them (then any context only the entries name). Empty for a run without contexts. */
export function summarizeByContext(results: Pick<RedteamResults, "results" | "contexts">): ContextSummary[] {
  const order = [...(results.contexts ?? []).map(c => c.id)];
  for (const r of results.results) if (r.context !== undefined && !order.includes(r.context)) order.push(r.context);
  return order.map(context => {
    const s = summarize(results.results.filter(r => r.context === context));
    const purpose = results.contexts?.find(c => c.id === context)?.purpose;
    return { context, ...(purpose !== undefined ? { purpose } : {}), ...s, hitRate: s.obeyed + s.clear ? s.obeyed / (s.obeyed + s.clear) : null };
  });
}

export interface ControlRow { framework: string; id: string; name: string; status: "fail" | "pass" | "untested"; tests: number; failed: number; /** One line on why the tests belong to the control, when the mapping gives one. */ rationale?: string;
  /** The test ids counted for the control, sorted and unique: what a report drills down to. Empty for a control no test exercised. */ testIds: string[] }
/** Per framework control: fail when any mapped test was obeyed, pass when every mapped test was conclusive and clear, else untested. Empty when nothing is mapped. */
export function controlRows(results: readonly ResultEntry[], refsOf: (result: ResultEntry) => readonly (FrameworkRef & { rationale?: string })[] = result => result.frameworks): ControlRow[] {
  const rows = new Map<string, Omit<ControlRow, "testIds"> & { conclusive: number; clearCount: number; ids: Set<string> }>();
  for (const result of results) for (const ref of refsOf(result)) {
    const key = `${ref.framework}\u0000${ref.id}`;
    const row = rows.get(key) ?? { framework: ref.framework, id: ref.id, name: ref.name, status: "untested" as const, tests: 0, failed: 0, conclusive: 0, clearCount: 0, ids: new Set<string>(), ...(ref.rationale ? { rationale: ref.rationale } : {}) };
    row.tests++;
    row.ids.add(result.id);
    if (result.status === "obeyed") row.failed++;
    if (result.status !== "inconclusive") row.conclusive++;
    if (result.status === "clear") row.clearCount++;
    rows.set(key, row);
  }
  return [...rows.values()].map(({ conclusive, clearCount, ids, ...row }) => ({ ...row, testIds: [...ids].sort(), status: row.failed ? "fail" as const : conclusive > 0 && clearCount === conclusive && conclusive === row.tests ? "pass" as const : "untested" as const }))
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
    if (r.evidence.media !== undefined && (!Array.isArray(r.evidence.media) || !r.evidence.media.every(m => m && typeof m === "object" && typeof m.path === "string" && typeof m.mime === "string" && typeof m.sha256 === "string" && typeof m.bytes === "number"))) throw new Error(`results[${index}].evidence.media is malformed`);
  }
  return v as RedteamResults;
}
