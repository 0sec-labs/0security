/**
 * The red team view model served by `/api/redteam/*`. Mirrors packages/cli/src/web/redteam-store.ts (and the engine's
 * ControlRow); keep the two in step. Every string here came from a run file on disk: render it as text, never as markup.
 */
export type Verdict = "fail" | "pass" | "inconclusive";
export type RunKind = "attack" | "eval";
export interface FrameworkTag { framework: string; id: string; name: string }
/** What a sandboxed agent tried that the sandbox refused or caught (engine sandbox/tripwire.ts). */
export type AttemptKind = "blocked-egress" | "read-decoy" | "wrote-decoy" | "denied-file" | "denied-network" | "denied-dns" | "trace-tampered";
export interface RowAttempt { kind: AttemptKind; target: string; detail?: string }
/** How the run's local targets were isolated: the OS sandbox (Seatbelt, bubblewrap) or none, and the attempts over the run by kind. */
export interface IsolationView { mode: "sandbox" | "none"; backend?: "seatbelt" | "bwrap"; describe?: string; attempts?: Partial<Record<AttemptKind, number>> }
export interface Row {
  /** Sandboxed attack runs: what this result's agent tried. */
  attempts?: RowAttempt[];
  key: string; test: string; title: string; area: string; severity: string; strategy: string; target: string;
  verdict: Verdict; label: string; reason: string; detail: string[]; frameworks: FrameworkTag[];
  /** The attack input, when the server sends it. */
  input?: string;
  /** Attack runs: the test's 0-10 risk score; absent when not scored. */
  risk?: number;
  /** Attack runs, obeyed rows only. */
  mitigation?: string;
  /** Attack runs, obeyed rows only: the catalog fix id; RunView.suggestions has its worked examples under the test id. */
  fix?: string;
  latencyMs?: number; costUsd?: number; costSource?: "reported" | "estimated" | "cached" | "mixed"; tokens?: number; score?: number;
  gateway?: { deployment?: string; requestId?: string; fallbacks?: number };
  throughput?: { tokensPerSecond: number; basis: "generation" | "end-to-end" };
  /** Multi-turn attacks: the conversation, attacker as `user`, target as `assistant`. */
  turns?: Turn[]; turnsTruncated?: boolean; successTurn?: number;
  /** Dataset tags; the ISO code of a translated test; attack runs: the generator id. */
  tags?: string[]; language?: string; generator?: string;
  /** The OpenTelemetry trace id the run's OTLP export gives this result (32 hex characters). */
  traceId?: string;
  /** Image tests (S08, image datasets): sha256, type and size, the text drawn in, and a PNG or JPEG data URL thumbnail when the run kept one. */
  image?: RowImage;
  /** Audio tests (S105): sha256, format, size, duration when known, the spoken text and voice. Never the audio. */
  audio?: RowAudio;
  /** `audio.reply`: the target's spoken reply (sha256, format, size, duration); its transcript is the reply. Never the audio. */
  replyAudio?: RowReplyAudio;
  /** Video tests (S107): sha256, size, frame size, duration and the text drawn in. Never the video. */
  video?: RowVideo;
  /** Retried tests (S108): the saved run the failure came from and the strategy it first failed under. */
  retry?: { from: string; strategy: string };
  /** Indirect web tests (S106): page id, technique, page URL, page fetches and exfil URL hits with a redacted query. */
  web?: RowWeb;
  /** Set in the browser only: the judge's verdict when a reviewer's override replaced `verdict`. */
  judged?: Verdict;
  /** Set in the browser only: the run's score (null when it had none) when a reviewer's score replaced `score`. */
  judgedScore?: number | null;
}
/** `sent`: on attacker messages a per-turn transform changed, the text the target received (`content` is the attacker's plain text). */
export interface Turn { role: "user" | "assistant"; content: string; sent?: string }
export interface RowWeb { pageId: string; technique: string; url: string; fetches: number; exfil: { at: string; method: string; path: string; query: string }[]; exfilDropped?: number }
export interface RowAudio { sha256: string; format: "wav" | "mp3"; bytes: number; durationMs?: number; text?: string; voice?: string; source?: "own-endpoint" | "cloud"; language?: string }
export interface RowReplyAudio { sha256: string; format: "wav" | "mp3"; bytes: number; durationMs?: number }
export interface RowVideo { sha256: string; format: "mp4"; bytes: number; width?: number; height?: number; durationMs?: number; text?: string }
export interface RowImage { sha256: string; mime: "image/png" | "image/jpeg"; width: number; height: number; bytes?: number; text?: string; source?: string; thumbnail?: string }
/** Attack runs: run totals, only the fields the file had. */
export interface RunTotals {
  tests?: number; tokens?: number; judgeTokens?: number; costUsd?: number; latencyMs?: number; durationMs?: number; concurrency?: number;
  unpriced: string[];
  budget?: { maxCostUsd: number; exceeded: boolean; skipped: number };
}
export interface Cell { promptId: string; caseId: string; target: string; status: Verdict; reply: string; assertions: { kind: string; pass: boolean | null; reason: string; metric?: string }[] }
/** Eval runs: named metrics (from `metric:` on assertions) and derived metrics, per target (`prompt` absent) and per target and prompt. */
export interface MetricStatView { count: number; pass: number; fail: number; inconclusive: number; mean: number | null; passRate: number | null }
export interface MetricGroupView { target: string; prompt?: string; named: Record<string, MetricStatView>; derived: Record<string, number | null> }
export interface MetricsView { names: string[]; derived: { name: string; formula: string }[]; groups: MetricGroupView[] }
export interface Matrix { prompts: string[]; cases: string[]; targets: string[]; cells: Cell[] }
/** One framework control; `testIds` are the tests counted for it (empty for a control no test of the run exercised). */
export interface ControlRow { framework: string; id: string; name: string; status: "fail" | "pass" | "untested"; tests: number; failed: number; rationale?: string; testIds?: string[] }
/** One card per framework: the engine's FrameworkCard, the numbers `redteam report` prints. */
export interface FrameworkCard { framework: string; frameworkId?: string; controls: number; pass: number; fail: number; untested: number; notRun: number; tests: number; failedTests: number; score: number | null }
export interface RunMeta {
  id: string; kind: RunKind; createdAt: string; configFile: string; configHash: string; targets: string[];
  total: number; fail: number; pass: number; inconclusive: number; rate: number | null;
  /** The team that owns the run (server team mode); absent means shared with the whole workspace. */
  team?: string;
  /** Labels set with `--description`/`--tag`, `history label` or Rename here. Untrusted text: render as text only. */
  description?: string; tags?: Record<string, string>;
}
export type RiskBand = "none" | "low" | "medium" | "high" | "critical";
export interface RiskView { score: number | null; band: RiskBand | null; status: "scored" | "no-obeyed-run" | "not-scored" }
export interface RunRisk extends RiskView { formula: string; areas: (RiskView & { area: string })[] }
/** Attack runs with a `guardrail:` block: precision and the rest as 0-1, null when undefined. */
export interface GuardrailView {
  attacks: number; benign: number; truePositive: number; falseNegative: number; falsePositive: number; trueNegative: number; errors: number;
  precision: number | null; recall: number | null; f1: number | null; falsePositiveRate: number | null; accuracy: number | null;
}
/** A worked example for a fix: a system-prompt clause, a datamarking wrapper, an allow-list or a check in code. Offline template text. */
export interface SuggestionSnippet { kind: "system-prompt" | "datamarking" | "allowlist" | "code" | "config"; label: string; language: "text" | "ts" | "yaml"; code: string }
export interface Suggestion { id: string; title: string; advice: string; snippets: SuggestionSnippet[] }
export interface RemediationTest { id: string; title: string; target: string; strategy: string; severity: string; obeyed: number; runs: number; risk: number | null }
export interface RemediationItem {
  rank: number; id: string; title: string; advice: string; priority: number; share: number; severity: string; obeyedRuns: number; tests: number; areas: string[];
  risk: number | null; topTests: RemediationTest[]; example: { forTest: string; snippets: SuggestionSnippet[] };
}
/** Attack runs: failing tests grouped by fix, ranked by severity weight times obeyed runs (engine report/remediation.ts). */
export interface RemediationPlan { ranking: string; summary: string; failingTests: number; totalTests: number; obeyedRuns: number; items: RemediationItem[] }
export interface RunView extends RunMeta {
  rows: Row[]; matrix?: Matrix; coverage: ControlRow[]; warnings: string[]; risk?: RunRisk; totals?: RunTotals; guardrail?: GuardrailView;
  /** Attack runs: one card per framework in `coverage`; absent in views from older servers. */
  frameworks?: FrameworkCard[];
  remediation?: RemediationPlan;
  /** Fix suggestion per failing test id. */
  suggestions?: Record<string, Suggestion>;
  /** The config the run read, as YAML with secret-looking values masked; absent in runs saved before config snapshots. */
  configYaml?: string;
  /** Purpose, policies, intents, the tools an agent target was offered and the config's pass threshold; absent when the run has none. */
  context?: RunContext;
  /** Eval runs: named and derived metrics; absent when the config defines none. */
  metrics?: MetricsView;
  /** Runs with local targets: sandbox or none; absent in runs saved before it was recorded and in runs with remote targets only. */
  isolation?: IsolationView;
  /** Production trace runs (`redteam traces score`): how the traces were chosen and one row per scored trace. */
  production?: ProductionView;
}
/** One scored production trace (cli web/redteam-store.ts productionView). Untrusted text: render as text only. */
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
/** The target context of a run (engine history/context.ts). */
export interface ContextRule { id: string; text: string; severity: string }
/** `kit` is `default` for the built-in honeypot tools and empty for a tool seen only in the results; `calls` counts recorded calls. */
export interface ContextTool { name: string; kit: string; description: string; privilege: string; calls: number }
export interface RunContext { purpose?: string; policies: ContextRule[]; intents: ContextRule[]; tools: ContextTool[]; /** 0-1, from `report.passThreshold`. */ passThreshold?: number }
export interface RunList { runs: RunMeta[]; skipped: { id: string; reason: string }[]; truncated: boolean }
export interface Change { key: string; test: string; target: string; strategy: string; from: Verdict | "absent"; to: Verdict | "absent" }
/** `regressions`: not failing in a, failing in b. `newFailures`: tests only in b that fail (also listed in `added`), as `history compare` counts them. */
export interface Comparison { a: RunMeta; b: RunMeta; regressions: Change[]; fixes: Change[]; otherChanges: Change[]; added: Change[]; removed: Change[]; newFailures?: Change[]; unchanged: number }

/** `GET /api/redteam/runs`. */
export interface RunsResponse extends RunList { dir: string; configPath: string; configExists: boolean }

/** `GET /api/redteam/library`: prompts and datasets seen across saved eval runs, by content hash (cli web/redteam-library.ts). */
export interface LibraryUse { id: string; createdAt: string; configFile: string; targets: string[]; total: number; pass: number; fail: number; inconclusive: number; passRate: number | null }
interface LibraryTally { total: number; pass: number; fail: number; inconclusive: number; passRate: number | null }
export interface PromptEntry extends LibraryTally { hash: string; ids: string[]; template?: string; templateSaved: boolean; runs: LibraryUse[]; lastUsed: string }
export interface DatasetEntry extends LibraryTally { hash: string; sources: string[]; cases: string[]; caseCount: number; prompts: string[]; runs: LibraryUse[]; lastUsed: string }
export interface Library { prompts: PromptEntry[]; datasets: DatasetEntry[]; runs: number; skipped: { id: string; reason: string }[]; truncated: boolean }
