/**
 * Runs one production trace scoring pass over decoded spans: read, select, redact, grade through the recorded-reply path of the eval
 * runner, and build the results (see score.ts for each step). The caller supplies the judge (built from the config like `redteam
 * evals` does) and stores the results; nothing here touches the network or the disk except through the judge it is given.
 */
import type { ReceivedSpan } from "./decode.js";
import { pickSessions } from "./session.js";
import { sampledIn, traceMatches, createJudgeBudget, groupTraces, planTraceScoring, productionResults, redactTrace, selectTraces, toScorable, TRACE_SCORE_DEFAULTS, type ProductionInfo, type ProductionResults, type ScorableTrace, type TraceScoreSpec } from "./score.js";
import { runEvals, type EvalCell } from "../prompt-eval/run.js";
import { buildResults } from "../prompt-eval/report.js";
import type { AssertionContext, EvalJudge, EvalJudgeFor } from "../prompt-eval/assertions.js";
import { defaultRedact } from "../history/store.js";

export interface ScoreTracesOptions {
  spec: TraceScoreSpec;
  spans: readonly ReceivedSpan[];
  mode: ProductionInfo["mode"];
  /** The file name, receiver URL or store kind, for the results. Never a credential. */
  from: string;
  /** Masks credential-looking text; applied to every trace before grading and to every stored string. Default: the history's redactor. */
  redact?: (text: string) => string;
  judge?: EvalJudge;
  noJudgeReason?: string;
  judgeFor?: EvalJudgeFor;
  external?: AssertionContext["external"];
  noExternalReason?: string;
  toolVersion: string; configHash: string; configPath: string;
  startedAt: string;
  now: () => Date;
  concurrency?: number;
  stopping?: () => boolean;
  onCell?: (cell: EvalCell) => void;
}

export interface ScoreTracesOutcome { results: ProductionResults; selected: ScorableTrace[] }

export async function scoreTraces(options: ScoreTracesOptions): Promise<ScoreTracesOutcome> {
  const { spec } = options;
  const redact = options.redact ?? defaultRedact;
  const groups = groupTraces(options.spans);
  const decode = (id: string, spans: ReceivedSpan[]) => toScorable(id, spans, spec.fields ?? {});
  const session = spec.session ? pickSessions(groups, spec.session, options.now(), {
    decode, matches: trace => traceMatches(trace, spec.filter),
    sample: id => sampledIn(id, spec.sampleRate ?? TRACE_SCORE_DEFAULTS.sampleRate),
    maxTraces: spec.maxTraces ?? TRACE_SCORE_DEFAULTS.maxTraces,
  }) : undefined;
  const picked = session ?? selectTraces([...groups].map(([id, spans]) => decode(id, spans)), spec);
  // Redacted before any grader runs: the judge, an external grader and the stored run only ever see the masked text.
  const selected = picked.selected.map(trace => redactTrace(trace, redact));
  const maxJudgeCalls = spec.maxJudgeCalls ?? TRACE_SCORE_DEFAULTS.maxJudgeCalls;
  const budget = createJudgeBudget(maxJudgeCalls);
  const plan = planTraceScoring(spec, selected);
  const warnings: string[] = [];
  const { stats } = picked;
  warnings.push(`production traces (${options.mode}): ${stats.seen} trace(s) seen, ${stats.selected} scored; ${stats.noOutput} had no reply to grade, ${stats.filtered} ${session ? "excluded by session selection" : "did not match the filter"}, ${stats.sampledOut} fell outside the sampling rate, ${stats.overCap} were over maxTraces`);
  // A clipped reply was not graded whole: a phrase past the cut could flip any content check, so such a cell is never a pass.
  const clippedIds = new Set(selected.filter(trace => trace.outputTruncated).map(trace => trace.traceId));
  const unclip = (cell: EvalCell): void => {
    if (!clippedIds.has(cell.case) || cell.status !== "pass") return;
    cell.status = "inconclusive";
    cell.note = "the reply was clipped before grading (too long for the trace text limit), so its checks cannot pass";
  };
  const onCell = options.onCell ? (cell: EvalCell) => { unclip(cell); options.onCell!(cell); } : undefined;
  const outcome = selected.length ? await runEvals({
    evals: plan.evals, targets: plan.targets, ...(plan.include ? { include: plan.include } : {}), concurrency: options.concurrency ?? 1, clean: redact,
    ...(options.judge ? { judge: budget.wrap(options.judge) } : {}), ...(options.noJudgeReason ? { noJudgeReason: options.noJudgeReason } : {}),
    ...(options.judgeFor ? { judgeFor: budget.wrapFor(options.judgeFor) } : {}),
    ...(options.external ? { external: options.external } : {}), ...(options.noExternalReason ? { noExternalReason: options.noExternalReason } : {}),
    ...(options.stopping ? { stopping: options.stopping } : {}), ...(onCell ? { onCell } : {}),
  }) : { cells: [], stopped: false };
  for (const cell of outcome.cells) unclip(cell);
  if (budget.refused()) warnings.push(`the judge budget (maxJudgeCalls ${maxJudgeCalls}) was used up: ${budget.refused()} model-graded check(s) are inconclusive`);
  if (!selected.length) warnings.push("no trace was scored, so the run is inconclusive");
  const sessions = session?.summarize(outcome.cells, options.configHash);
  if (sessions) warnings.push(`sessions: ${sessions.windows.length} scored, ${sessions.pendingTraces} trace(s) still active, ${sessions.excludedTraces} without valid session data or outside the time window`);
  const base = buildResults({
    toolVersion: options.toolVersion, configHash: options.configHash, configPath: options.configPath, startedAt: options.startedAt, completedAt: options.now().toISOString(),
    minPass: plan.evals.thresholds.minPass, stopped: outcome.stopped, cells: outcome.cells, targets: plan.targets.map(target => ({ name: target.name, kind: "production-traces" })), warnings,
  });
  const results = productionResults(base, {
    ...(sessions ? { sessions } : {}),
    mode: options.mode, from: options.from, stats, sampleRate: spec.sampleRate ?? TRACE_SCORE_DEFAULTS.sampleRate, maxTraces: spec.maxTraces ?? TRACE_SCORE_DEFAULTS.maxTraces,
    judgeCalls: budget.used(), maxJudgeCalls, judgeRefused: budget.refused(),
  }, selected);
  return { results, selected };
}
