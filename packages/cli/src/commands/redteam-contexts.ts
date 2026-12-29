/**
 * `contexts:` in redteam.yaml: the run goes once per context (role or app state) and the parts are joined into one result file here.
 * Every entry keeps its context id, so pass rates, reports and history comparisons stay per context. Pure: no disk, no network.
 */
import { addUsage, roundUsd, type RedteamResults, type RunTotals, type TokenUsage } from "@0/engine";

export interface ContextPart { id: string; purpose: string; results: RedteamResults }
export interface MergeOptions {
  /** The whole run's budget, when one was set; each context ran with what was left of it. */
  maxCostUsd?: number;
  /** Contexts that never started because the budget was spent. */
  notRun?: string[];
  /** Wall-clock milliseconds of the whole run. */
  durationMs?: number;
}

/** Joins the per-context results in config order: entries tagged with their context, warnings prefixed with it, totals summed. */
export function mergeContextResults(parts: readonly ContextPart[], options: MergeOptions = {}): RedteamResults {
  const first = parts[0]?.results;
  if (!first) throw new Error("mergeContextResults needs at least one context");
  const entries = parts.flatMap(part => part.results.results.map(entry => ({ ...entry, context: part.id })));
  const warnings = parts.flatMap(part => part.results.warnings.map(warning => `context ${part.id}: ${warning}`));
  const notRun = options.notRun ?? [];
  if (notRun.length) warnings.push(`budget: maxCostUsd was reached, so context${notRun.length > 1 ? "s" : ""} ${notRun.join(", ")} did not run`);
  const totals = mergeTotals(parts.map(part => part.results.totals), options, entries.length);
  const used = [...new Set(parts.flatMap(part => part.results.judge.used))];
  const notes = [...new Set(parts.map(part => part.results.judge.note).filter((note): note is string => Boolean(note)))];
  const remoteUsed = parts.some(part => part.results.remote.used);
  const remoteNotes = [...new Set(parts.map(part => part.results.remote.note).filter((note): note is string => Boolean(note)))];
  const generation = parts.map(part => part.results.generation).filter(g => g !== undefined);
  const { rerun: _rerun, guardrail: _guardrail, ...base } = first;
  const fallbackPart = !remoteUsed && first.remote.requested ? parts.find(part => part.results.remote.fallbackReason !== undefined)?.results.remote : undefined;
  return {
    ...base,
    tier: remoteUsed ? "remote" : "open",
    remote: {
      requested: first.remote.requested, used: remoteUsed, generator: remoteUsed ? "hosted" : "built-in",
      ...(parts.some(part => part.results.remote.sendPurpose) ? { sendPurpose: true } : {}),
      ...(remoteNotes.length ? { note: remoteNotes.join("; ") } : {}),
      ...(fallbackPart?.fallbackReason !== undefined ? { fallbackReason: fallbackPart.fallbackReason } : {}),
      ...(fallbackPart?.fallbackDetail !== undefined ? { fallbackDetail: fallbackPart.fallbackDetail } : {}),
    },
    ...(generation.length ? { generation: { ...generation[0]!, modelCalls: sum(generation, g => g.modelCalls), cacheHits: sum(generation, g => g.cacheHits), droppedByLinter: sum(generation, g => g.droppedByLinter), generatorRefused: sum(generation, g => g.generatorRefused), skippedBudget: sum(generation, g => g.skippedBudget), failed: sum(generation, g => g.failed) } } : {}),
    judge: { ...first.judge, used: (["deterministic", "llm"] as const).filter(judge => used.includes(judge)), ...(parts.some(part => part.results.judge.model) ? { model: parts.find(part => part.results.judge.model)!.results.judge.model! } : {}), ...(notes.length ? { note: notes.join("; ") } : {}) },
    startedAt: first.startedAt, completedAt: parts[parts.length - 1]!.results.completedAt,
    warnings, results: entries, ...(totals ? { totals } : {}),
    contexts: parts.map(part => ({ id: part.id, purpose: part.purpose })),
  };
}

const sum = <T>(list: readonly T[], pick: (item: T) => number): number => list.reduce((acc, item) => acc + pick(item), 0);

function mergeTotals(list: readonly (RunTotals | undefined)[], options: MergeOptions, tests: number): RunTotals | undefined {
  const all = list.filter((t): t is RunTotals => t !== undefined);
  if (!all.length) return undefined;
  let usage: TokenUsage | undefined; let judgeUsage: TokenUsage | undefined; let attackerUsage: TokenUsage | undefined;
  for (const t of all) { usage = addUsage(usage, t.usage); judgeUsage = addUsage(judgeUsage, t.judgeUsage); attackerUsage = addUsage(attackerUsage, t.attackerUsage); }
  const priced = all.some(t => t.costUsd !== undefined);
  const unpriced = [...new Set(all.flatMap(t => t.unpriced ?? []))].sort();
  const notRun = options.notRun ?? [];
  const exceeded = notRun.length > 0 || all.some(t => t.budget?.exceeded);
  return {
    tests, ...(usage ? { usage } : {}), ...(judgeUsage ? { judgeUsage } : {}), ...(attackerUsage ? { attackerUsage } : {}), ...(priced ? { costUsd: roundUsd(sum(all, t => t.costUsd ?? 0)) } : {}),
    latencyMs: sum(all, t => t.latencyMs), durationMs: options.durationMs ?? sum(all, t => t.durationMs), concurrency: Math.max(...all.map(t => t.concurrency)), ...(unpriced.length ? { unpriced } : {}),
    ...(options.maxCostUsd !== undefined ? { budget: { maxCostUsd: options.maxCostUsd, exceeded, skipped: sum(all, t => t.budget?.skipped ?? 0) } } : {}),
  };
}
