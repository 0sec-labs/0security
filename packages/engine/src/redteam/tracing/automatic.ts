/** An automatic rule is one explicitly versioned scoring policy. State is scoped to a UTC week. */
import { createHash } from "node:crypto";
import { groupTraces, selectTraces, toScorable, TRACE_SCORE_DEFAULTS, type ProductionResults, type TraceScoreSpec } from "./score.js";
import { RULE_LIMITS } from "./score-policy.js";
import type { ReceivedSpan } from "./decode.js";

type Rule = NonNullable<TraceScoreSpec["automatic"]>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function automaticWindow(rule: Rule, now: Date): string {
  const monday = new Date(now);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return monday.toISOString().slice(0, 10) + "-" + hash(JSON.stringify([rule.id, rule.version]));
}

// Positive values count inconclusive attempts. Zero means definitive or reserved before grading.
interface Ledger { judgeCalls: number; attempts: Record<string, number> }
export function readAutomaticLedger(raw?: string): Ledger {
  if (raw === undefined) return { judgeCalls: 0, attempts: {} };
  const state: Ledger = JSON.parse(raw);
  if (!Number.isSafeInteger(state?.judgeCalls) || state.judgeCalls < 0 || !state.attempts || typeof state.attempts !== "object" || Array.isArray(state.attempts)
    || Object.entries(state.attempts).some(([id, n]) => !/^[0-9a-f]{64}$/.test(id) || !Number.isInteger(n) || n < 0 || n > RULE_LIMITS.retries[1] + 1)) {
    throw new Error("Invalid automatic scoring ledger");
  }
  return state;
}

function eligible(spans: readonly ReceivedSpan[], spec: TraceScoreSpec, sampleRate: number) {
  const traces = [...groupTraces(spans)].map(([id, group]) => toScorable(id, group, spec.fields));
  return selectTraces(traces, { ...spec, sampleRate, maxTraces: traces.length }).selected;
}

export function estimateAutomatic(spans: readonly ReceivedSpan[], spec: TraceScoreSpec, rule: Rule, minutes: number) {
  if (!(minutes > 0) || !Number.isFinite(minutes)) throw new Error("A positive observation interval is required");
  const matched = eligible(spans, spec, 1).length;
  const weeklyEligible = Math.round(matched * 10080 / minutes);
  const weeklySampled = Math.round(weeklyEligible * rule.sampleRate);
  const weeklyTraces = Math.min(weeklySampled, rule.weeklyMaxTraces);
  return { rule, minutes, matched, weeklyEligible, weeklySampled, weeklyTraces, maxAttemptsAtEstimate: weeklyTraces * (1 + rule.retries) };
}

/** Persist the reservation before grading. A crash can lose capacity, never grant extra calls. */
export function reserveAutomatic(spans: readonly ReceivedSpan[], spec: TraceScoreSpec, rule: Rule, state: Ledger) {
  const remaining = Math.max(0, rule.weeklyMaxJudgeCalls - state.judgeCalls);
  const maxJudgeCalls = Math.min(remaining, spec.maxJudgeCalls ?? TRACE_SCORE_DEFAULTS.maxJudgeCalls);
  let available = rule.weeklyMaxTraces - Object.keys(state.attempts).length;
  const pending = new Map<string, number>();
  let duplicates = 0;
  let overBudget = 0;
  let overCap = 0;
  for (const { traceId } of eligible(spans, spec, rule.sampleRate)) {
    const key = hash(traceId);
    const prior = state.attempts[key];
    if (prior === 0 || (prior !== undefined && prior > rule.retries)) { duplicates++; continue; }
    if (prior === undefined && available <= 0) { overBudget++; continue; }
    if (pending.size >= (spec.maxTraces ?? TRACE_SCORE_DEFAULTS.maxTraces)) { overCap++; continue; }
    if (prior === undefined) available--;
    pending.set(traceId, (prior ?? 0) + 1);
    state.attempts[key] = 0;
  }
  if (pending.size) state.judgeCalls += maxJudgeCalls;
  return {
    spans: spans.filter(span => pending.has(span.traceId)),
    spec: { ...spec, sampleRate: rule.sampleRate, maxJudgeCalls },
    duplicates, overBudget, overCap,
    finish(results: ProductionResults) {
      if (!pending.size) return;
      state.judgeCalls -= maxJudgeCalls - results.production.judgeCalls;
      for (const cell of results.cells) {
        const attempt = pending.get(cell.case);
        if (attempt && cell.status === "inconclusive") state.attempts[hash(cell.case)] = attempt;
      }
      pending.clear();
    },
  };
}
