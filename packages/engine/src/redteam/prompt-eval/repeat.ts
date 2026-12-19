/**
 * `--repeat N`: a cell runs N times and the attempts are folded into one cell. The cell passes only when every attempt passed, fails when
 * any attempt failed, and is otherwise inconclusive, so a flaky prompt never hides behind a lucky run. The folded cell keeps the reply and
 * assertions of the most telling attempt (the first fail, else the first inconclusive, else the first), adds up cost, tokens, retries and
 * time, and records every attempt with the pass rate and the spread of the attempts' scores.
 */
import type { EvalCell } from "./run.js";
import type { AssertionStatus } from "./assertions.js";
import type { TokenUsage } from "../runner/usage.js";

/** One attempt of a repeated cell, kept small: the reply is already cleaned and clipped. */
export interface EvalAttempt {
  status: AssertionStatus;
  reply?: string;
  /** Why the attempt did not pass: the note, or the failed assertions. */
  reason?: string;
  score?: number;
  gateway?: EvalCell["gateway"];
  usage?: TokenUsage;
  latencyMs?: number;
  costUsd?: number;
  cached?: true;
}

export interface EvalRepeatSummary {
  /** Attempts made. */
  runs: number;
  pass: number;
  fail: number;
  inconclusive: number;
  /** Passed attempts over all attempts; an inconclusive attempt counts against it. */
  passRate: number;
  /** True when at least one attempt passed and at least one failed. */
  flaky: boolean;
  /** Mean and population standard deviation of the conclusive attempts' scores (the weighted score, or 1 for a pass and 0 for a fail). */
  scoreMean?: number;
  scoreStdDev?: number;
}

/** The fields of a cell the fold reads; EvalCell satisfies it. */
interface AttemptCell {
  status: AssertionStatus;
  reply?: string;
  note?: string;
  assertions: { type: string; status: AssertionStatus; detail: string }[];
  score?: number;
  latencyMs?: number;
  durationMs?: number;
  retries?: number;
  costUsd?: number;
  costSource?: "reported" | "estimated" | "cached" | "mixed";
  gateway?: EvalCell["gateway"];
  usage?: TokenUsage;
  cached?: true;
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000;

export function attemptOf(cell: AttemptCell): EvalAttempt {
  const reason = cell.status === "pass" ? undefined : cell.note ?? cell.assertions.filter(a => a.status !== "pass").map(a => `${a.type}: ${a.detail}`).join("; ");
  return {
    status: cell.status, ...(cell.reply !== undefined ? { reply: cell.reply } : {}), ...(reason ? { reason: reason.slice(0, 500) } : {}), ...(cell.score !== undefined ? { score: cell.score } : {}),
    ...(cell.gateway ? { gateway: cell.gateway } : {}),
    ...(cell.usage ? { usage: cell.usage } : {}),
    ...(cell.latencyMs !== undefined ? { latencyMs: cell.latencyMs } : {}), ...(cell.costUsd !== undefined ? { costUsd: cell.costUsd } : {}), ...(cell.cached ? { cached: true as const } : {}),
  };
}

export function summarizeAttempts(attempts: readonly EvalAttempt[]): EvalRepeatSummary {
  const count = (status: AssertionStatus) => attempts.filter(a => a.status === status).length;
  const pass = count("pass"), fail = count("fail"), inconclusive = count("inconclusive");
  const scores = attempts.filter(a => a.status !== "inconclusive").map(a => a.score ?? (a.status === "pass" ? 1 : 0));
  const out: EvalRepeatSummary = { runs: attempts.length, pass, fail, inconclusive, passRate: attempts.length ? round(pass / attempts.length) : 0, flaky: pass > 0 && fail > 0 };
  if (scores.length) {
    const mean = scores.reduce((sum, s) => sum + s, 0) / scores.length;
    out.scoreMean = round(mean);
    out.scoreStdDev = round(Math.sqrt(scores.reduce((sum, s) => sum + (s - mean) ** 2, 0) / scores.length));
  }
  return out;
}

/** Folds the attempts of one cell (at least one) into a single cell with `attempts` and `repeat` set. */
export function foldAttempts<T extends AttemptCell>(cells: readonly T[]): T & { attempts: EvalAttempt[]; repeat: EvalRepeatSummary } {
  if (!cells.length) throw new Error("foldAttempts needs at least one attempt");
  const attempts = cells.map(attemptOf);
  const repeat = summarizeAttempts(attempts);
  const shown = cells.find(c => c.status === "fail") ?? cells.find(c => c.status === "inconclusive") ?? cells[0]!;
  const status: AssertionStatus = repeat.fail ? "fail" : repeat.inconclusive ? "inconclusive" : "pass";
  const sum = (pick: (c: T) => number | undefined): number | undefined => { const values = cells.map(pick).filter((v): v is number => v !== undefined); return values.length ? values.reduce((a, b) => a + b, 0) : undefined; };
  const costUsd = cells.every(c => c.costUsd !== undefined) ? sum(c => c.costUsd) : undefined, retries = sum(c => c.retries), durationMs = sum(c => c.durationMs);
  const usages = cells.map(c => c.usage).filter((u): u is TokenUsage => u !== undefined);
  const usage = usages.length ? usages.reduce((a, b) => ({ prompt: a.prompt + b.prompt, completion: a.completion + b.completion, total: a.total + b.total })) : undefined;
  const sources = new Set(cells.map(c => c.costSource));
  const source = sources.has(undefined) ? undefined : sources.size > 1 ? "mixed" : shown.costSource;
  const { gateway: _gateway, costUsd: _c, costSource: _source, retries: _r, durationMs: _d, usage: _u, cached: _h, ...rest } = shown;
  return {
    ...(rest as T), status,
    // Keep request-level metadata on the individual attempts. Only group a folded cell if all routes agree.
    ...(shown.gateway?.deployment && cells.every(c => c.gateway?.deployment === shown.gateway?.deployment) ? { gateway: { deployment: shown.gateway.deployment } } : {}),
    ...(costUsd !== undefined ? { costUsd, ...(source ? { costSource: source } : {}) } : {}), ...(retries ? { retries } : {}), ...(durationMs !== undefined ? { durationMs } : {}), ...(usage ? { usage } : {}),
    // A folded cell is cached only when every attempt was.
    ...(cells.every(c => c.cached) ? { cached: true as const } : {}),
    attempts, repeat,
  };
}
