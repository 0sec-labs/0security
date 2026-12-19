/**
 * `0security redteam traces score|watch --config redteam.yaml`: grades the live traffic of an application from its own OpenTelemetry
 * traces with the catalog assertions of the config's `tracing.score` block, and saves each pass as an eval run tagged
 * `source=production-traces`, so the console's Production traces page can list, trend and open it. The logic lives in the engine
 * (redteam/tracing/score.ts, score-run.ts, score-pull.ts); this file reads the spans, builds the judge as `redteam evals` does, and
 * writes the results.
 *
 * Sources, exactly one per command:
 *   --file <otlp.json>   an OTLP/JSON export (`{ resourceSpans: [...] }`), read once. Offline.
 *   --receive [port]     a local OTLP/HTTP receiver for `--seconds` (or until Ctrl-C); it binds 127.0.0.1 unless --host names another.
 *   --pull               the recent traces of the Tempo or Langfuse server that `tracing.pull` names (`lookbackMinutes`).
 *
 * Off unless invoked: nothing listens or connects until one of these commands runs. Every trace is redacted (credential-like values
 * masked) before any grader sees it. What leaves the machine: with --pull, requests to the trace store the operator named; for
 * model-graded checks only, the selected and redacted input, reply and context of each trace to the configured judge endpoint (at most
 * `maxJudgeCalls` requests); for webhook, moderation or classifier checks, the reply to the URL their variable names. Nothing else.
 *
 * Exit codes match `redteam evals`: 0 every service at or above minPass, 1 below it, 2 inconclusive (no trace scored, a check that
 * could not decide, the judge budget used up). `watch` repeats a receive or pull pass every window and exits with the worst code.
 */
import { resolve } from "node:path";
import type { Command } from "commander";
import { withTraceLedger } from "./redteam-trace-ledger.js";
import { automaticWindow, reserveAutomatic, estimateAutomatic, configHash, isLoopbackHost, createOpenAiCompatibleJudge, decodeOtlpJson, defaultRedact, EXTERNAL_TYPES, flatAssertions, judgeFromModel, JUDGE_API_KEY_ENV, listRecentTraces, nodeHistoryFs, RECEIVER_LIMITS, resolveTracePull, scoreTraces, splitType, startOtlpReceiver, TRACE_SCORE_DEFAULTS, TRACE_SCORE_LIMITS, TRACE_SCORE_TAG, type EvalJudge, type ExternalGraders, type HistoryFs, type JudgeModel, type OtlpReceiver, type OtlpReceiverOptions, type ProductionResults, type ReceivedSpan, type RedteamConfig, type TraceScoreSpec } from "@0/engine";
import { VERSION } from "@0/engine/shared";
import { UsageError } from "./output.js";
import { defaultRunDeps, redact, type RunDeps } from "./redteam-run.js";
import { loadConfigWithText } from "./redteam-config-run.js";
import { addRunLabelOptions, recordRun, runLabelsOf } from "./redteam-history.js";
import { judgeAuth } from "./redteam-targets-vertex.js";
import { providerJudges } from "./redteam-grader.js";
import { addEnvFileOption } from "./env-file.js";

export const DEFAULT_TRACES_RESULTS_FILE = "redteam-traces-results.json";
/** A receive window ends early only after this long without a new span, so a trace is not cut in half. */
const QUIET_MS = 2000;
const DEFAULT_WATCH_EVERY_SECONDS = 300;
const MODEL_GRADED = ["llm-rubric", "agent-rubric", "factuality", "answer-relevance", "context-faithfulness", "context-relevance", "context-recall", "conversation-relevance", "g-eval", "model-graded-closedqa"];
// eslint-disable-next-line no-control-regex
const stripControl = (text: string): string => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

export interface TracesCliOptions {
  config: string;
  automatic?: boolean; estimateWeekly?: number;
  file?: string; receive?: string | boolean; pull?: boolean;
  host?: string; seconds?: number;
  sampleRate?: number; maxTraces?: number; maxJudgeCalls?: number; minPass?: number; lookback?: number;
  results?: string; history?: boolean; noHistory?: boolean; description?: string; tag?: string[];
  /** watch only */
  every?: number; rounds?: number;
}
export interface TracesExtras {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => Date;
  historyFs?: HistoryFs;
  createJudgeModel?: (config: { baseUrl: string; model: string; apiKey?: string }) => JudgeModel;
  startReceiver?: (options: OtlpReceiverOptions) => Promise<OtlpReceiver>;
  /** Waits a receive window; resolves early when `stop` is called (Ctrl-C). Tests replace it. */
  wait?: (ms: number, signal: { stopped: boolean; onStop: (wake: () => void) => void }) => Promise<void>;
}
const extrasDefault: TracesExtras = { fetch: (url, init) => fetch(url, init), now: () => new Date() };

/** Masks credential-like values: the run's redactor and the history's (bearer tokens too). */
const clean = (text: string): string => defaultRedact(redact(text, ""));

type Source = { kind: "file"; path: string } | { kind: "receive"; port: number; host: string; seconds: number } | { kind: "pull"; lookbackMinutes: number };

const number = (name: string, value: number | undefined, min: number, max: number, whole: boolean): void => {
  if (value === undefined) return;
  if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) throw new UsageError(`${name} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`);
};

/** The config's `tracing.score` with the flags over it. */
export function resolveSpec(config: RedteamConfig, options: TracesCliOptions, path: string): TraceScoreSpec {
  const spec = config.tracing?.score;
  if (!spec) throw new UsageError(`${path} has no tracing.score block: add one with the assertions to run on each trace (see the docs page "Score production traces").`);
  number("--sample-rate", options.sampleRate, 0.0001, 1, false);
  number("--max-traces", options.maxTraces, 1, TRACE_SCORE_LIMITS.maxTraces, true);
  number("--max-judge-calls", options.maxJudgeCalls, 0, TRACE_SCORE_LIMITS.maxJudgeCalls, true);
  number("--min-pass", options.minPass, 0, 1, false);
  return {
    ...spec, ...(options.sampleRate !== undefined ? { sampleRate: options.sampleRate } : {}), ...(options.maxTraces !== undefined ? { maxTraces: options.maxTraces } : {}),
    ...(options.maxJudgeCalls !== undefined ? { maxJudgeCalls: options.maxJudgeCalls } : {}), ...(options.minPass !== undefined ? { minPass: options.minPass } : {}),
  };
}

export function resolveSource(spec: TraceScoreSpec, options: TracesCliOptions, watch: boolean): Source {
  const chosen = [options.file !== undefined, options.receive !== undefined && options.receive !== false, options.pull === true].filter(Boolean).length;
  if (chosen !== 1) throw new UsageError(watch ? "redteam traces watch needs one source: --receive [port] or --pull." : "redteam traces score needs exactly one source: --file <otlp.json>, --receive [port] or --pull.");
  if (options.file !== undefined) {
    if (watch) throw new UsageError("redteam traces watch reads live traces: use --receive or --pull (score a file once with `redteam traces score --file`).");
    return { kind: "file", path: options.file };
  }
  if (options.pull) {
    number("--lookback", options.lookback, 1, TRACE_SCORE_LIMITS.lookbackMinutes, true);
    return { kind: "pull", lookbackMinutes: options.lookback ?? spec.pull?.lookbackMinutes ?? TRACE_SCORE_DEFAULTS.lookbackMinutes };
  }
  const port = options.receive === true || options.receive === undefined ? spec.receive?.port ?? 4318 : Number(options.receive);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--receive must be a port number from 0 to 65535 (0 picks a free port).");
  const host = options.host?.trim() || spec.receive?.host || "127.0.0.1";
  if (!isLoopbackHost(host)) throw new UsageError("--host must be a loopback address (127.0.0.1, another 127.x address, ::1 or localhost): the receiver keeps every trace it is sent, so it never listens on a network address.");
  number("--seconds", options.seconds, 1, TRACE_SCORE_LIMITS.receiveSeconds, true);
  return { kind: "receive", port, host, seconds: options.seconds ?? spec.receive?.seconds ?? TRACE_SCORE_DEFAULTS.receiveSeconds };
}

/** The model judge, the per-provider judges and the external graders, built only when a check needs them (as `redteam evals` does). */
function graders(config: RedteamConfig, spec: TraceScoreSpec, deps: RunDeps, extras: TracesExtras): { judge?: EvalJudge; noJudgeReason?: string; judgeFor?: ReturnType<typeof providerJudges>; external?: ExternalGraders; notes: string[] } {
  const flat = flatAssertions(spec.assert);
  const bases = flat.map(a => splitType(a.type)?.base ?? "");
  const notes: string[] = [];
  const ownGrader = (a: object): boolean => (a as { provider?: unknown }).provider !== undefined;
  const create = extras.createJudgeModel ?? ((c: { baseUrl: string; model: string; apiKey?: string }) => createOpenAiCompatibleJudge(c, extras.fetch as typeof fetch));
  const out: ReturnType<typeof graders> = { notes };
  if (flat.some(ownGrader)) out.judgeFor = providerJudges(deps.env, create);
  if (flat.some((a, i) => MODEL_GRADED.includes(bases[i]!) && !ownGrader(a))) {
    const endpoint = deps.env[config.judge.endpointEnv]?.trim() ?? "";
    const model = deps.env[config.judge.modelEnv]?.trim() ?? "";
    if (config.judge.mode === "deterministic") out.noJudgeReason = "judge mode is deterministic; set judge: llm (or both) with a judge endpoint and model to grade model-graded checks";
    else if (!endpoint || !model) out.noJudgeReason = `${!endpoint ? config.judge.endpointEnv : config.judge.modelEnv} is not set, so there is no model to grade with`;
    else {
      try {
        const auth = judgeAuth(config.judge, deps.env[JUDGE_API_KEY_ENV]?.trim(), deps.env, extras.fetch as typeof fetch, endpoint);
        out.judge = judgeFromModel(create({ baseUrl: endpoint, model, ...auth }));
        deps.err(`judge: model-graded checks send each selected trace's redacted input, reply and context to ${new URL(endpoint).host} (at most maxJudgeCalls requests).`);
      } catch (error) { throw new UsageError(`judge: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}`); }
    }
    if (!out.judge) notes.push(`model-graded checks will be reported as inconclusive, never as passed: ${out.noJudgeReason}`);
  }
  if (bases.some(base => (EXTERNAL_TYPES as readonly string[]).includes(base))) {
    out.external = { fetch: extras.fetch as unknown as ExternalGraders["fetch"], env: deps.env };
    deps.err("external graders (webhook, moderation, classifier) send each selected trace's redacted reply to the URL their variable names.");
  }
  return out;
}

function readFileSpans(path: string, deps: RunDeps): ReceivedSpan[] {
  let text: string;
  try { text = deps.readText(resolve(path)); } catch { throw new UsageError(`Cannot read ${path}.`); }
  if (Buffer.byteLength(text) > 64 * 1024 * 1024) throw new UsageError(`${path} is larger than 64 MiB.`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new UsageError(`${path} is not JSON (expected an OTLP/JSON export with resourceSpans).`); }
  try { return decodeOtlpJson(parsed); } catch (error) { throw new UsageError(`${path}: ${stripControl(error instanceof Error ? error.message : String(error)).slice(0, 160)}.`); }
}

const defaultWait: NonNullable<TracesExtras["wait"]> = (ms, signal) => new Promise(done => {
  const timer = setTimeout(done, ms);
  signal.onStop(() => { clearTimeout(timer); done(); });
});

/** One scoring pass over the given spans: grade, write the results file, save the run. Returns the exit code. */
async function scorePass(input: { spans: ReceivedSpan[]; from: string; mode: Source["kind"]; spec: TraceScoreSpec; config: RedteamConfig; configText: string; options: TracesCliOptions; notes: string[] }, deps: RunDeps, extras: TracesExtras): Promise<{ code: 0 | 1 | 2; results: ProductionResults }> {
  const { spec, config, options } = input;
  const g = graders(config, spec, deps, extras);
  const startedAt = extras.now().toISOString();
  const { results } = await scoreTraces({
    spec, spans: input.spans, mode: input.mode, from: input.from, redact: clean, toolVersion: VERSION, configHash: configHash(config), configPath: options.config, startedAt, now: extras.now,
    ...(g.judge ? { judge: g.judge } : {}), ...(g.noJudgeReason ? { noJudgeReason: g.noJudgeReason } : {}), ...(g.judgeFor ? { judgeFor: g.judgeFor } : {}), ...(g.external ? { external: g.external } : {}),
  });
  results.warnings.push(...input.notes, ...g.notes);
  const resultsPath = resolve(options.results ?? DEFAULT_TRACES_RESULTS_FILE);
  try { deps.writeOutput(resultsPath, `${JSON.stringify(results, null, 2)}\n`); } catch (error) { throw new UsageError(`Cannot write results ${resultsPath}: ${error instanceof Error ? error.message : String(error)}`); }
  deps.out(summary(results));
  deps.err(`Wrote ${resultsPath}`);
  if (!options.noHistory && options.history !== false) {
    const labels = runLabelsOf(options);
    const tags = { ...labels.tags, ...TRACE_SCORE_TAG, mode: input.mode, ...(options.automatic && spec.automatic ? { rule: spec.automatic.id, ruleVersion: spec.automatic.version } : {}) };
    const id = recordRun({ kind: "eval", results, config: options.config, configHash: configHash(config), configText: input.configText, ...(config.team ? { team: config.team } : {}), ...(labels.description !== undefined ? { description: labels.description } : {}), tags }, { err: deps.err, fs: extras.historyFs ?? nodeHistoryFs });
    if (id) deps.err(`Saved as run ${id}. Open it in the console under Evaluations > Production traces, or: 0security redteam history show ${id} --config ${options.config}`);
  }
  return { code: results.exitCode, results };
}

/** A short text summary: counts, the pass rate per service, and the first failing traces with the check that failed. */
export function summary(results: ProductionResults): string {
  const s = results.production.stats;
  const lines = [`Production traces: ${s.selected} scored of ${s.seen} seen (${s.noOutput} without a reply, ${s.filtered} filtered out, ${s.sampledOut} sampled out, ${s.overCap} over the cap).`];
  for (const t of results.targets) lines.push(`  ${t.target}: ${t.pass} passed, ${t.fail} failed, ${t.inconclusive} inconclusive${t.passRate !== null ? ` (pass rate ${Math.round(t.passRate * 100)}%)` : ""}`);
  const failing = results.cells.filter(cell => cell.status !== "pass").slice(0, 10);
  for (const cell of failing) {
    const why = cell.assertions.find(a => a.status !== "pass");
    lines.push(`  ${cell.status === "fail" ? "FAIL" : "inconclusive"} ${cell.case} (${cell.target}): ${stripControl(why ? `${why.type}: ${why.detail}` : cell.note ?? "").slice(0, 160)}`);
  }
  if (results.production.judgeRefused) lines.push(`  judge budget used up: ${results.production.judgeRefused} model-graded check(s) were not sent.`);
  lines.push(`Exit ${results.exitCode}: ${results.exitCode === 0 ? "every service is at or above minPass" : results.exitCode === 1 ? "a service is below minPass" : "inconclusive"}.`);
  return `${lines.join("\n")}\n`;
}

interface Collector { from: string; next(signal: { stopped: boolean; onStop: (wake: () => void) => void }, last?: boolean): Promise<{ spans: ReceivedSpan[]; notes: string[] }>; close(): Promise<void> }

async function openSource(source: Source, spec: TraceScoreSpec, config: RedteamConfig, deps: RunDeps, extras: TracesExtras, everySeconds?: number, automatic?: TraceScoreSpec["automatic"]): Promise<Collector> {
  if (source.kind === "file") {
    return { from: source.path.split(/[\\/]/).pop() ?? source.path, next: async () => ({ spans: readFileSpans(source.path, deps), notes: [] }), close: async () => undefined };
  }
  if (source.kind === "pull") {
    if (!config.tracing?.pull) throw new UsageError(`--pull reads from the trace store that tracing.pull names; add tracing.pull (kind tempo or langfuse, urlEnv, ...) to the config.`);
    let endpoint;
    try { endpoint = resolveTracePull(config.tracing.pull, deps.env); } catch (error) { throw new UsageError(stripControl(error instanceof Error ? error.message : String(error))); }
    const limit = Math.min(TRACE_SCORE_LIMITS.maxTraces, Math.ceil((spec.maxTraces ?? TRACE_SCORE_DEFAULTS.maxTraces) / (automatic?.sampleRate ?? spec.sampleRate ?? 1)));
    const seen = new Set<string>();
    let lookback = source.lookbackMinutes;
    deps.err(`pull: reading up to ${limit} trace(s) of the last ${lookback} minute(s) from ${new URL(endpoint.baseUrl).host} (${endpoint.kind}).`);
    return {
      from: endpoint.kind,
      next: async () => {
        let listed;
        try { listed = await listRecentTraces(endpoint, { fetch: extras.fetch, now: extras.now(), lookbackMinutes: lookback, limit }); }
        catch (error) { throw new UsageError(stripControl(error instanceof Error ? error.message : String(error)).slice(0, 240)); }
        // In automatic mode only the persistent ledger knows which arrivals are eligible retries.
        if (automatic) return { spans: listed.spans, notes: listed.errors.map(error => `pull: ${error}`) };
        // A watch lists overlapping windows: a trace already scored is not scored again.
        const spans = listed.spans.filter(span => !seen.has(span.traceId));
        for (const span of spans) seen.add(span.traceId);
        if (seen.size > 20_000) seen.clear();
        if (everySeconds) lookback = Math.max(1, Math.ceil(everySeconds / 60) + 1);
        return { spans, notes: listed.errors.map(error => `pull: ${error}`) };
      },
      close: async () => undefined,
    };
  }
  let receiver: OtlpReceiver;
  try { receiver = await (extras.startReceiver ?? startOtlpReceiver)({ port: source.port, host: source.host, acceptAll: true, maxTraces: RECEIVER_LIMITS.traces }); }
  catch (error) {
    const code = (error as { code?: string }).code;
    throw new UsageError(`--receive: cannot listen on ${source.host}:${source.port}${code === "EADDRINUSE" ? " (the port is in use; pick another or 0 for a free one)" : code ? ` (${code})` : ""}.`);
  }
  deps.err(`otlp: receiving traces at ${receiver.url} for ${everySeconds ?? source.seconds} s per window (point your app's OTLP/HTTP exporter here; Ctrl-C to score what has arrived and stop).`);
  const wait = extras.wait ?? defaultWait;
  return {
    from: receiver.url,
    next: async (signal, last) => {
      await wait((everySeconds ?? source.seconds) * 1000, signal);
      // The last window (or Ctrl-C) takes every trace; a watch window leaves traces that are still receiving spans for the next one.
      const spans = receiver.drain(signal.stopped || last || !everySeconds ? 0 : QUIET_MS);
      const stats = receiver.stats();
      return { spans, notes: stats.overLimit || stats.rejected ? [`receiver: ${stats.overLimit} span(s) over the limits and ${stats.rejected} request(s) rejected so far`] : [] };
    },
    close: () => receiver.close(),
  };
}

/** Ctrl-C ends the current window early (the arrived traces are still scored) and stops a watch. */
function stopSignal(deps: RunDeps): { signal: { stopped: boolean; onStop: (wake: () => void) => void }; dispose: () => void } {
  const wakers = new Set<() => void>();
  const signal = { stopped: false, onStop: (wake: () => void) => { wakers.add(wake); } };
  const handler = () => { signal.stopped = true; for (const wake of wakers) wake(); wakers.clear(); };
  deps.proc.on("SIGINT", handler); deps.proc.on("SIGTERM", handler);
  return { signal, dispose: () => { deps.proc.off("SIGINT", handler); deps.proc.off("SIGTERM", handler); } };
}

function load(options: TracesCliOptions, deps: RunDeps): { config: RedteamConfig; text: string } {
  if (!options.config) throw new UsageError("required option '--config <file>' not specified");
  return loadConfigWithText(options.config, deps.readText, { requireTargets: false });
}

function automaticRule(spec: TraceScoreSpec, options: TracesCliOptions) {
  if (!spec.automatic) throw new UsageError("Add tracing.score.automatic with an explicit version, sample rate, weekly budgets and retries.");
  if (options.sampleRate !== undefined) throw new UsageError("Set tracing.score.automatic.sampleRate instead of --sample-rate for automatic scoring.");
  if (spec.session) throw new UsageError("Automatic scoring supports individual traces only. Score completed sessions separately.");
  if (flatAssertions(spec.assert).some(a => (EXTERNAL_TYPES as readonly string[]).includes(splitType(a.type)?.base ?? ""))) {
    throw new UsageError("Automatic scoring cannot budget external graders. Choose local or judge assertions.");
  }
  return spec.automatic;
}

/** `redteam traces score`: one pass. Returns the exit code. */
export async function runTracesScore(options: TracesCliOptions, deps: RunDeps = defaultRunDeps, extras: TracesExtras = extrasDefault): Promise<number> {
  runLabelsOf(options);
  const { config, text } = load(options, deps);
  const spec = resolveSpec(config, options, options.config);
  const source = resolveSource(spec, options, false);
  if (options.estimateWeekly !== undefined) {
    number("--estimate-weekly", options.estimateWeekly, 1, 10080, true);
    if (source.kind !== "file") throw new UsageError("--estimate-weekly needs --file with a representative OTLP export.");
    const rule = automaticRule(spec, options);
    deps.out(JSON.stringify(estimateAutomatic(readFileSpans(source.path, deps), spec, rule, options.estimateWeekly), null, 2));
    return 0;
  }
  const collector = await openSource(source, spec, config, deps, extras);
  const stop = stopSignal(deps);
  try {
    const got = await collector.next(stop.signal);
    return (await scorePass({ spans: got.spans, from: collector.from, mode: source.kind, spec, config, configText: text, options, notes: got.notes }, deps, extras)).code;
  } finally { stop.dispose(); await collector.close(); }
}

/** `redteam traces watch`: a pass per window (`--every` seconds) until Ctrl-C or `--rounds`. Exits with the worst code of the passes, 2 when no window had traces. */
export async function runTracesWatch(options: TracesCliOptions, deps: RunDeps = defaultRunDeps, extras: TracesExtras = extrasDefault): Promise<number> {
  runLabelsOf(options);
  const { config, text } = load(options, deps);
  const spec = resolveSpec(config, options, options.config);
  // Watch drains or deduplicates each window. A conversation may span windows and would silently lose turns.
  if (spec.session) throw new UsageError("Session scoring needs a complete batch. Use redteam traces score --file with all turns for the scoring interval.");
  const source = resolveSource(spec, options, true);
  const rule = options.automatic ? automaticRule(spec, options) : undefined;
  number("--every", options.every, 5, TRACE_SCORE_LIMITS.receiveSeconds, true);
  number("--rounds", options.rounds, 1, 100_000, true);
  const every = options.every ?? (source.kind === "receive" ? source.seconds : DEFAULT_WATCH_EVERY_SECONDS);
  const collector = await openSource(source, spec, config, deps, extras, every, rule);
  const stop = stopSignal(deps);
  const wait = extras.wait ?? defaultWait;
  let worst = 0; let round = 0; let scored = false;
  try {
    for (;;) {
      round++;
      // A pull pass reads the store first and then waits; a receive pass waits inside next() while spans arrive.
      const got = await collector.next(stop.signal, options.rounds !== undefined && round >= options.rounds);
      const input = { spans: got.spans, from: collector.from, mode: source.kind, spec, config, configText: text, options, notes: got.notes };
      if (rule && got.spans.length) {
        await withTraceLedger(options.config, automaticWindow(rule, extras.now()), async (state, save) => {
          const plan = reserveAutomatic(got.spans, spec, rule, state);
          const note = `automatic ${rule.id}@${rule.version}: ${plan.duplicates} duplicate(s), ${plan.overCap} over per-pass limit, ${plan.overBudget} over weekly trace budget, up to ${plan.spec.maxJudgeCalls} judge calls this pass`;
          deps.err(note);
          if (plan.overBudget) worst = 2;
          if (!plan.spans.length) return;
          save();
          const pass = await scorePass({ ...input, spans: plan.spans, spec: plan.spec, notes: [...got.notes, note] }, deps, extras);
          plan.finish(pass.results);
          save();
          scored = true;
          worst = Math.max(worst, pass.code);
        });
      } else if (!rule && (got.spans.length || source.kind === "pull")) {
        scored = true;
        worst = Math.max(worst, (await scorePass(input, deps, extras)).code);
      } else deps.err("otlp: no traces arrived in this window; nothing was scored.");
      if (stop.signal.stopped || (options.rounds !== undefined && round >= options.rounds)) break;
      if (source.kind === "pull") await wait(every * 1000, stop.signal);
      if (stop.signal.stopped) break;
    }
  } finally { stop.dispose(); await collector.close(); }
  // A watch that scored nothing at all is inconclusive (exit 2), as a score pass over an empty window is.
  if (!scored) { deps.err("otlp: no window had traces; nothing was scored, so the watch is inconclusive."); return Math.max(worst, 2); }
  return worst;
}

const num = (value: string): number => Number(value);

export function registerRedteamTracesCommands(redteam: Command, deps: RunDeps = defaultRunDeps): void {
  const traces = redteam.command("traces").description("Score live production traces (OpenTelemetry) with the eval assertions of tracing.score in redteam.yaml");
  const common = (command: Command): Command => addRunLabelOptions(addEnvFileOption(command))
    .option("--config <file>", "The redteam.yaml with a tracing.score block; required")
    .option("--receive [port]", "Listen for OTLP/HTTP traces on this port (default tracing.score.receive.port, else 4318; 0 picks a free one)")
    .option("--host <host>", "Loopback address the receiver binds (default 127.0.0.1; only 127.x, ::1 or localhost)")
    .option("--pull", "Read the recent traces of the Tempo or Langfuse server that tracing.pull names")
    .option("--lookback <minutes>", "With --pull: how far back to list traces (default tracing.score.pull.lookbackMinutes, else 60)", num)
    .option("--sample-rate <rate>", "Score this share of the matching traces, chosen by trace id (0 to 1; default tracing.score.sampleRate, else 1)", num)
    .option("--max-traces <n>", `Score at most this many traces per pass (default tracing.score.maxTraces, else ${TRACE_SCORE_DEFAULTS.maxTraces})`, num)
    .option("--max-judge-calls <n>", `Send at most this many requests to the judge per pass; checks beyond it are inconclusive (default ${TRACE_SCORE_DEFAULTS.maxJudgeCalls})`, num)
    .option("--min-pass <rate>", "Pass rate (0 to 1) each service needs for exit 0 (default tracing.score.minPass, else 1)", num)
    .option("--results <file>", `Where to write the machine-readable results (default ${DEFAULT_TRACES_RESULTS_FILE})`)
    .option("--no-history", "Do not save the pass to .redteam/runs/ next to the config");
  common(traces.command("score"))
    .description("Score production traces once: from an OTLP/JSON export (--file), a local receiver window (--receive) or a trace store (--pull); exits 1 below minPass, 2 if inconclusive")
    .option("--estimate-weekly <minutes>", "Preview automatic scoring volume from this many minutes of --file data, without grading", num)
    .option("--file <otlp.json>", "Read the spans from this OTLP/JSON export ({ resourceSpans: [...] }); offline")
    .option("--seconds <n>", "With --receive: how long to listen before scoring (default tracing.score.receive.seconds, else 60); Ctrl-C scores early", num)
    .action(async (options: TracesCliOptions) => { process.exitCode = await runTracesScore(options, deps); });
  common(traces.command("watch"))
    .description("Score production traces continuously: one pass per window from a local receiver (--receive) or a trace store (--pull), each saved as a run; Ctrl-C to stop")
    .option("--automatic", "Apply the versioned tracing.score.automatic rule and persist weekly budgets across windows")
    .option("--every <seconds>", `Length of a window (default: receive.seconds for --receive, ${DEFAULT_WATCH_EVERY_SECONDS} for --pull)`, num)
    .option("--seconds <n>", "Same as --every for --receive", num)
    .option("--rounds <n>", "Stop after this many passes (default: until Ctrl-C)", num)
    .action(async (options: TracesCliOptions) => { process.exitCode = await runTracesWatch({ ...options, ...(options.every === undefined && options.seconds !== undefined ? { every: options.seconds } : {}) }, deps); });
}
